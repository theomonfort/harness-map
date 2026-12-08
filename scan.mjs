// Static discovery of a repository's Copilot harness: agents, skills, MCP
// servers, instructions, hooks and extensions from the repo, the user's
// ~/.copilot config, installed plugins, and the CLI built-ins.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

export const COPILOT_HOME = process.env.COPILOT_HOME || join(homedir(), ".copilot");

export const BUILTIN_AGENTS = [
    ["explore", "Read-only codebase exploration"],
    ["general-purpose", "Full-capability sub-agent"],
    ["rubber-duck", "Critiques plans and implementations"],
    ["code-review", "Reviews diffs for real bugs"],
    ["research", "GitHub and web research"],
    ["security-review", "Security vulnerability review"],
    ["task", "Runs commands, reports pass/fail"],
];

export const BUILTIN_MCP = [["github-mcp-server", "GitHub API (built-in)"]];

const MCP_ALIASES = { github: "github-mcp-server", "github-mcp": "github-mcp-server" };

export function norm(name) {
    return String(name || "").trim().toLowerCase().replace(/\s+/g, "-");
}

export function nodeId(kind, name) {
    return `${kind}:${norm(name)}`;
}

export function extensionNodeId(source, name, plugin = "") {
    const scope = norm(source);
    return scope === "plugin" && plugin
        ? `extension:plugin:${norm(plugin)}:${norm(name)}`
        : `extension:${scope}:${norm(name)}`;
}

function safeRead(path) {
    try {
        return readFileSync(path, "utf8");
    } catch {
        return null;
    }
}

function listDir(path) {
    try {
        return readdirSync(path);
    } catch {
        return [];
    }
}

function isDir(path) {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

function parseJsonc(text) {
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch {
        try {
            const stripped = text
                .replace(/("(?:\\.|[^"\\])*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m, str) => str ?? "")
                .replace(/,(\s*[}\]])/g, "$1");
            return JSON.parse(stripped);
        } catch {
            return null;
        }
    }
}

// Minimal YAML frontmatter reader: scalar `key: value` pairs and inline arrays.
export function parseFrontmatter(text) {
    const out = { body: text || "" };
    if (!text) return out;
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    if (!m) return out;
    out.body = m[2];
    for (const line of m[1].split(/\r?\n/)) {
        const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
        if (!kv) continue;
        let value = kv[2].trim();
        if (value.startsWith("[")) {
            out[kv[1]] = [...value.matchAll(/['"]([^'"]+)['"]|([^,\[\]\s'"]+)/g)].map((x) => x[1] ?? x[2]);
        } else {
            out[kv[1]] = value.replace(/^['"]|['"]$/g, "");
        }
    }
    return out;
}

function git(cwd, args) {
    try {
        return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
        return "";
    }
}

export function resolveRepo(cwd) {
    const root = git(cwd, ["rev-parse", "--show-toplevel"]) || cwd;
    const remote = git(root, ["config", "--get", "remote.origin.url"]);
    let name = basename(root);
    const slug = remote.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/);
    if (slug) name = slug[1];
    const key = remote ? `remote:${remote.replace(/\.git$/, "")}` : `path:${root}`;
    const hash = createHash("sha1").update(key).digest("hex").slice(0, 16);
    return { root, name, key, hash, branch: git(root, ["branch", "--show-current"]) };
}

class Graph {
    constructor() {
        this.nodes = new Map();
        this.edges = new Map();
    }

    add(kind, name, info) {
        const id = info.id || nodeId(kind, name);
        const existing = this.nodes.get(id);
        if (existing) {
            if (!existing.sources.includes(info.source)) existing.sources.push(info.source);
            existing.shadowed = [...(existing.shadowed || []), { source: info.source, plugin: info.plugin, path: info.path }];
            for (const [key, value] of Object.entries(info.meta || {})) {
                existing.meta[key] = Array.isArray(value) && Array.isArray(existing.meta[key])
                    ? [...new Set([...existing.meta[key], ...value])]
                    : value;
            }
            return existing;
        }
        const node = {
            id: info.id || id,
            kind,
            name,
            label: info.label || name,
            description: info.description || "",
            source: info.source,
            sources: [info.source],
            plugin: info.plugin,
            path: info.path,
            meta: info.meta || {},
        };
        this.nodes.set(id, node);
        return node;
    }

    edge(from, to, why) {
        if (from === to) return;
        const key = `${from}|${to}`;
        if (!this.edges.has(key)) this.edges.set(key, { from, to, why });
    }
}

function scanAgentsDir(graph, dir, source, plugin) {
    for (const file of listDir(dir)) {
        if (!file.endsWith(".md")) continue;
        const path = join(dir, file);
        const fm = parseFrontmatter(safeRead(path));
        const name = fm.name || file.replace(/\.agent\.md$|\.md$/, "");
        const node = graph.add("agent", name, {
            source,
            plugin,
            path,
            description: fm.description,
            label: fm.name || name,
            meta: { model: fm.model, tools: Array.isArray(fm.tools) ? fm.tools : [], body: fm.body },
        });
        node.meta.custom = true;
    }
}

function scanSkillsDir(graph, dir, source, plugin) {
    for (const entry of listDir(dir)) {
        const path = join(dir, entry, "SKILL.md");
        const text = safeRead(path);
        if (text == null) continue;
        const fm = parseFrontmatter(text);
        graph.add("skill", fm.name || entry, { source, plugin, path, description: fm.description });
    }
}

function scanMcpFile(graph, path, source, plugin) {
    const json = parseJsonc(safeRead(path));
    if (!json || typeof json !== "object") return;
    const servers = json.mcpServers || json.servers || (json.mcp && json.mcp.servers) || {};
    for (const [name, cfg] of Object.entries(servers)) {
        const transport = cfg?.type || (cfg?.command ? "stdio" : cfg?.url ? "http" : "");
        graph.add("mcp", name, {
            source,
            plugin,
            path,
            description: cfg?.command ? `${cfg.command} ${(cfg.args || []).filter((a) => !String(a).startsWith("/")).slice(0, 3).join(" ")}` : cfg?.url || "",
            meta: { transport },
        });
    }
}

function skipString(source, start) {
    const quote = source[start];
    let value = "";
    for (let i = start + 1; i < source.length; i++) {
        const char = source[i];
        if (char === "\\") {
            if (i + 1 < source.length) value += source[++i];
            continue;
        }
        if (char === quote) return { value, end: i + 1, template: quote === "`" };
        value += char;
    }
    return { value: "", end: source.length, template: quote === "`" };
}

function literalCanvasIds(source) {
    const ids = new Set();
    const calls = /\bcreateCanvas\s*\(/g;
    for (let call; (call = calls.exec(source));) {
        let start = calls.lastIndex;
        while (/\s/.test(source[start] || "")) start++;
        if (source[start] !== "{") continue;
        let depth = 0;
        for (let i = start; i < source.length;) {
            const char = source[i];
            if (char === "'" || char === '"' || char === "`") {
                const str = skipString(source, i);
                i = str.end;
                continue;
            }
            if (char === "/" && source[i + 1] === "/") {
                i = source.indexOf("\n", i + 2);
                if (i < 0) break;
                continue;
            }
            if (char === "/" && source[i + 1] === "*") {
                const end = source.indexOf("*/", i + 2);
                if (end < 0) break;
                i = end + 2;
                continue;
            }
            if (char === "{") {
                depth++;
                i++;
                continue;
            }
            if (char === "}") {
                if (--depth === 0) break;
                i++;
                continue;
            }
            if (depth === 1 && (char === "i") && source.startsWith("id", i)
                && !/[\w$]/.test(source[i - 1] || "")
                && !/[\w$]/.test(source[i + 2] || "")) {
                let prev = i - 1;
                while (/\s/.test(source[prev] || "")) prev--;
                if (source[prev] === "{" || source[prev] === ",") {
                    let valueAt = i + 2;
                    while (/\s/.test(source[valueAt] || "")) valueAt++;
                    if (source[valueAt++] === ":") {
                        while (/\s/.test(source[valueAt] || "")) valueAt++;
                        if (["'", '"', "`"].includes(source[valueAt])) {
                            const str = skipString(source, valueAt);
                            if ((!str.template || !str.value.includes("${")) && str.value) ids.add(str.value);
                        }
                    }
                }
            }
            i++;
        }
    }
    return ids;
}

function scanExtensionsDir(graph, dir, source, plugin) {
    for (const entry of listDir(dir)) {
        const base = join(dir, entry);
        if (!["extension.mjs", "extension.cjs", "extension.js"].some((f) => existsSync(join(base, f)))) continue;
        const canvases = new Set();
        const tools = new Set();
        try {
            const manifest = JSON.parse(readFileSync(join(base, "extension.json"), "utf8"));
            for (const c of manifest.canvases || []) if (c.id) canvases.add(c.id);
            for (const t of manifest.tools || []) if (t.name) tools.add(t.name);
        } catch {
            /* no manifest */
        }
        const src = safeRead(join(base, "extension.mjs")) || "";
        for (const id of literalCanvasIds(src)) canvases.add(id);
        graph.add("extension", entry, {
            id: extensionNodeId(source, entry, plugin),
            source,
            plugin,
            path: base,
            meta: { canvases: [...canvases], tools: [...tools] },
        });
    }
}

function scanHooksDir(graph, dir, source) {
    for (const file of listDir(dir)) {
        if (!file.endsWith(".json")) continue;
        const path = join(dir, file);
        const json = parseJsonc(safeRead(path));
        const events = json?.hooks ? Object.keys(json.hooks) : [];
        graph.add("hook", file.replace(/\.json$/, ""), {
            source,
            path,
            description: events.length ? events.join(", ") : "hook config",
        });
    }
}

function scanPlugins(graph) {
    const root = join(COPILOT_HOME, "installed-plugins");
    for (const market of listDir(root)) {
        const marketDir = join(root, market);
        if (!isDir(marketDir)) continue;
        for (const plugin of listDir(marketDir)) {
            const dir = join(marketDir, plugin);
            if (!isDir(dir)) continue;
            const manifest = parseJsonc(safeRead(join(dir, "plugin.json"))) || {};
            const pluginName = manifest.name || plugin.replace(/-[0-9a-f]{8}$/, "").split("--").pop();
            scanSkillsDir(graph, join(dir, "skills"), "plugin", pluginName);
            scanAgentsDir(graph, join(dir, "agents"), "plugin", pluginName);
            for (const f of [".mcp.json", "mcp.json"]) scanMcpFile(graph, join(dir, f), "plugin", pluginName);
            scanExtensionsDir(graph, join(dir, "com.github.copilot", "extensions"), "plugin", pluginName);
        }
    }
}

function addStaticEdges(graph) {
    const agents = [...graph.nodes.values()].filter((n) => n.kind === "agent" && n.meta.custom);
    const skills = [...graph.nodes.values()].filter((n) => n.kind === "skill");
    for (const agent of agents) {
        for (const tool of agent.meta.tools || []) {
            let server = String(tool).split("/")[0];
            if (!String(tool).includes("/") || !server) continue;
            if (MCP_ALIASES[server]) server = MCP_ALIASES[server];
            const target = nodeId("mcp", server);
            if (!graph.nodes.has(target)) {
                graph.add("mcp", server, { source: "missing", description: `Referenced by ${agent.label}, not configured here` });
            }
            graph.edge(agent.id, target, "tools");
        }
        const body = agent.meta.body || "";
        for (const other of agents) {
            if (other === agent || other.label.length < 4 || other.source !== agent.source) continue;
            if (new RegExp(`\\b${escapeRe(other.label)}\\b`).test(body)) graph.edge(agent.id, other.id, "mention");
        }
        for (const skill of skills) {
            if (!skill.name.includes("-") && skill.name.length < 8) continue;
            if (new RegExp(`(^|[^\\w-])${escapeRe(skill.name)}([^\\w-]|$)`, "i").test(body)) graph.edge(agent.id, skill.id, "mention");
        }
        delete agent.meta.body;
    }
}

function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function scanHarness(cwd) {
    const repo = resolveRepo(cwd);
    const graph = new Graph();
    const R = repo.root;

    graph.add("session", "session", { source: "builtin", label: "Session", description: "Main agent (you + Copilot)" });

    // Instructions (repo first so it wins on name clashes).
    for (const [rel, label] of [
        [".github/copilot-instructions.md", "copilot-instructions.md"],
        ["AGENTS.md", "AGENTS.md"],
        ["CLAUDE.md", "CLAUDE.md"],
        ["GEMINI.md", "GEMINI.md"],
    ]) {
        if (existsSync(join(R, rel))) graph.add("instruction", `repo-${label}`, { source: "repo", path: join(R, rel), label, description: "Always loaded", meta: { always: true } });
    }
    const instrDir = join(R, ".github", "instructions");
    for (const file of listDir(instrDir)) {
        if (!file.endsWith(".instructions.md")) continue;
        const fm = parseFrontmatter(safeRead(join(instrDir, file)));
        graph.add("instruction", `repo-${file}`, {
            source: "repo",
            path: join(instrDir, file),
            label: file.replace(/\.instructions\.md$/, ""),
            description: fm.applyTo ? `applyTo: ${fm.applyTo}` : fm.description || "Path-scoped",
            meta: { applyTo: fm.applyTo || "" },
        });
    }
    if (existsSync(join(COPILOT_HOME, "copilot-instructions.md"))) {
        graph.add("instruction", "user-copilot-instructions.md", {
            source: "user",
            path: join(COPILOT_HOME, "copilot-instructions.md"),
            label: "copilot-instructions.md",
            description: "Personal, always loaded",
            meta: { always: true },
        });
    }

    // Repo
    scanAgentsDir(graph, join(R, ".github", "agents"), "repo");
    for (const d of [".github/skills", ".claude/skills", ".agents/skills"]) scanSkillsDir(graph, join(R, d), "repo");
    for (const f of [".mcp.json", ".github/mcp.json", ".vscode/mcp.json", ".copilot/mcp.json"]) scanMcpFile(graph, join(R, f), "repo");
    scanHooksDir(graph, join(R, ".github", "hooks"), "repo");
    scanExtensionsDir(graph, join(R, ".github", "extensions"), "repo");

    // User
    scanAgentsDir(graph, join(COPILOT_HOME, "agents"), "user");
    scanSkillsDir(graph, join(COPILOT_HOME, "skills"), "user");
    scanSkillsDir(graph, join(homedir(), ".agents", "skills"), "user");
    scanMcpFile(graph, join(COPILOT_HOME, "mcp-config.json"), "user");
    scanHooksDir(graph, join(COPILOT_HOME, "hooks"), "user");
    scanExtensionsDir(graph, join(COPILOT_HOME, "extensions"), "user");

    scanPlugins(graph);

    for (const [name, description] of BUILTIN_AGENTS) graph.add("agent", name, { source: "builtin", description });
    for (const [name, description] of BUILTIN_MCP) graph.add("mcp", name, { source: "builtin", description });

    addStaticEdges(graph);

    return {
        repo,
        scannedAt: new Date().toISOString(),
        nodes: [...graph.nodes.values()],
        edges: [...graph.edges.values()],
    };
}

