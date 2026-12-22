// Static discovery of a repository's agent harness: agents, skills, commands,
// MCP servers, instructions, hooks and extensions from the repo, the user's
// ~/.copilot config, installed plugins, the CLI built-ins, and other agent
// tools (Claude Code, Gemini CLI, Codex, Cursor, Windsurf).

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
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

export const MCP_ALIASES = { github: "github-mcp-server", "github-mcp": "github-mcp-server" };

export function norm(name) {
    return String(name || "").trim().toLowerCase().replace(/\s+/g, "-");
}

export function nodeId(kind, name) {
    return `${kind}:${norm(name)}`;
}

function includesCopilot(harnesses) {
    return !harnesses?.length || harnesses.includes("copilot") || harnesses.includes("shared");
}

export function isCopilotComponent(node) {
    return includesCopilot(node.meta?.harness);
}

function harnessNodeId(kind, name, harness) {
    return includesCopilot(harness) ? nodeId(kind, name) : `harness:${harness[0]}:${nodeId(kind, name)}`;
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

function listDir(path, options) {
    try {
        return readdirSync(path, options);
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

function scanAgentsDir(graph, dir, source, plugin, harness = "copilot") {
    for (const file of listDir(dir)) {
        if (!file.endsWith(".md")) continue;
        const path = join(dir, file);
        const fm = parseFrontmatter(safeRead(path));
        const name = fm.name || file.replace(/\.agent\.md$|\.md$/, "");
        const node = graph.add("agent", name, {
            id: harnessNodeId("agent", name, [harness]),
            source,
            plugin,
            path,
            description: fm.description,
            label: fm.name || name,
            meta: { model: fm.model, tools: Array.isArray(fm.tools) ? fm.tools : [], body: fm.body, harness: [harness] },
        });
        node.meta.custom = true;
    }
}

function scanSkillsDir(graph, dir, source, plugin, harness = "copilot") {
    const harnesses = [harness].flat();
    for (const entry of listDir(dir)) {
        const path = join(dir, entry, "SKILL.md");
        const text = safeRead(path);
        if (text == null) continue;
        const fm = parseFrontmatter(text);
        const name = fm.name || entry;
        graph.add("skill", name, { id: harnessNodeId("skill", name, harnesses), source, plugin, path, description: fm.description, meta: { harness: harnesses } });
    }
}

function scanMcpFile(graph, path, source, plugin, harness = "copilot") {
    const json = parseJsonc(safeRead(path));
    if (!json || typeof json !== "object") return;
    addMcpServers(graph, json.mcpServers || json.servers || (json.mcp && json.mcp.servers) || {}, path, source, plugin, harness);
}

function addMcpServers(graph, servers, path, source, plugin, harness) {
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) return;
    for (const [name, cfg] of Object.entries(servers)) {
        if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
        const command = typeof cfg.command === "string" ? cfg.command : "";
        const url = typeof cfg.url === "string" ? cfg.url : "";
        const transport = (typeof cfg.type === "string" && cfg.type) || (command ? "stdio" : url ? "http" : "");
        const args = Array.isArray(cfg.args) ? cfg.args.filter((a) => typeof a === "string" && !a.startsWith("/")).slice(0, 3) : [];
        graph.add("mcp", name, {
            id: harnessNodeId("mcp", name, [harness]),
            source,
            plugin,
            path,
            description: harness === "copilot" || harness === "shared" ? (command ? [command, ...args].join(" ") : url) : transport,
            meta: { transport, harness: [harness] },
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
            meta: { canvases: [...canvases], tools: [...tools], harness: ["copilot"] },
        });
    }
}

function scanHooksDir(graph, dir, source, harness = "copilot") {
    for (const file of listDir(dir)) {
        if (!file.endsWith(".json")) continue;
        const path = join(dir, file);
        const json = parseJsonc(safeRead(path));
        const events = json?.hooks ? Object.keys(json.hooks) : [];
        graph.add("hook", file.replace(/\.json$/, ""), {
            source,
            path,
            description: events.length ? events.join(", ") : "hook config",
            meta: { harness: [harness] },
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

// Hooks declared inline in a settings file (Claude Code, Gemini CLI).
function scanSettingsHooks(graph, path, source, harness, label) {
    const json = parseJsonc(safeRead(path));
    const events = json?.hooks && typeof json.hooks === "object" ? Object.keys(json.hooks) : [];
    if (!events.length) return;
    graph.add("hook", `${harness}-${source}-${basename(path)}`, { source, path, label, description: events.join(", "), meta: { harness: [harness] } });
}

// Slash commands: Claude/Cursor use Markdown, Gemini uses TOML. Nested dirs become namespaces.
function scanCommandsDir(graph, dir, source, harness, prefix = "") {
    for (const entry of listDir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
            scanCommandsDir(graph, path, source, harness, `${prefix}${entry.name}:`);
            continue;
        }
        if (!entry.isFile()) continue;
        const m = entry.name.match(/^(.+)\.(md|toml)$/);
        if (!m) continue;
        const text = safeRead(path) || "";
        const description = m[2] === "toml"
            ? (text.match(/^\s*description\s*=\s*["']([^"'\n]*)["']/m) || [])[1]
            : parseFrontmatter(text).description;
        const name = `${prefix}${m[1]}`;
        graph.add("command", `${harness}-${source}-${name}`, { source, path, label: `/${name}`, description: description || "Slash command", meta: { harness: [harness] } });
    }
}

// Rule files (Cursor .mdc, Windsurf .md) with optional globs / alwaysApply frontmatter.
function scanRulesDir(graph, dir, source, harness) {
    for (const file of listDir(dir)) {
        if (!/\.(mdc|md)$/.test(file)) continue;
        const path = join(dir, file);
        const fm = parseFrontmatter(safeRead(path));
        const globs = Array.isArray(fm.globs) ? fm.globs.join(",") : fm.globs || "";
        const always = fm.alwaysApply === "true" || fm.trigger === "always_on";
        graph.add("instruction", `${harness}-${source}-${file}`, {
            source,
            path,
            label: file.replace(/\.(mdc|md)$/, ""),
            description: always ? "Always applied" : globs ? `globs: ${globs}` : fm.description || "Rule",
            meta: { harness: [harness] },
        });
    }
}

function addInstructionFile(graph, path, source, label, harness, description) {
    if (!existsSync(path)) return;
    const harnesses = [harness].flat();
    const name = source === "repo" && includesCopilot(harnesses) ? `repo-${label}` : `${source}-${harnesses[0]}-${label}`;
    graph.add("instruction", name, { source, path, label, description, meta: { harness: harnesses } });
}

// Codex keeps MCP servers in TOML: [mcp_servers.<name>] with command/url keys.
function scanCodexToml(graph, path, source) {
    const text = safeRead(path);
    if (!text) return;
    const servers = Object.create(null);
    let current = null;
    for (const line of text.split(/\r?\n/)) {
        const header = line.match(/^\s*\[mcp_servers\.(?:"([^"]+)"|([^\]\s.]+))\]\s*$/);
        if (header) {
            current = servers[header[1] || header[2]] = {};
            continue;
        }
        if (/^\s*\[/.test(line)) {
            current = null;
            continue;
        }
        const kv = current && line.match(/^\s*(command|url|type)\s*=\s*["']([^"']*)["']/);
        if (kv) current[kv[1]] = kv[2];
    }
    addMcpServers(graph, servers, path, source, undefined, "codex");
}

// Nested CLAUDE.md / GEMINI.md / AGENTS.md below the repo root (tracked files only).
function nestedInstructionFiles(root) {
    return git(root, ["ls-files", "-z", "--", "*/CLAUDE.md", "*/GEMINI.md", "*/AGENTS.md", "*/CLAUDE.local.md"])
        .split("\0").filter(Boolean).slice(0, 60);
}

const HARNESS_BY_FILE = { "CLAUDE.md": ["claude", "copilot"], "CLAUDE.local.md": ["claude"], "GEMINI.md": ["gemini"], "AGENTS.md": ["shared"] };

function scanOtherHarnesses(graph, R) {
    const H = homedir();

    // Claude Code
    addInstructionFile(graph, join(R, "CLAUDE.local.md"), "repo", "CLAUDE.local.md", "claude", "Claude Code, personal project memory");
    addInstructionFile(graph, join(R, ".claude", "CLAUDE.md"), "repo", ".claude/CLAUDE.md", ["claude", "copilot"], "Claude Code project memory");
    scanAgentsDir(graph, join(R, ".claude", "agents"), "repo", undefined, "claude");
    scanCommandsDir(graph, join(R, ".claude", "commands"), "repo", "claude");
    for (const f of ["settings.json", "settings.local.json"]) scanSettingsHooks(graph, join(R, ".claude", f), "repo", "claude", `.claude/${f}`);
    addInstructionFile(graph, join(H, ".claude", "CLAUDE.md"), "user", "~/.claude/CLAUDE.md", "claude", "Claude Code user memory");
    scanAgentsDir(graph, join(H, ".claude", "agents"), "user", undefined, "claude");
    scanSkillsDir(graph, join(H, ".claude", "skills"), "user", undefined, ["claude", "copilot"]);
    scanCommandsDir(graph, join(H, ".claude", "commands"), "user", "claude");
    scanSettingsHooks(graph, join(H, ".claude", "settings.json"), "user", "claude", "~/.claude/settings.json");
    const claudeJson = parseJsonc(safeRead(join(H, ".claude.json")));
    if (claudeJson) {
        addMcpServers(graph, claudeJson.mcpServers, join(H, ".claude.json"), "user", undefined, "claude");
        addMcpServers(graph, claudeJson.projects?.[R]?.mcpServers, join(H, ".claude.json"), "user", undefined, "claude");
    }

    // Gemini CLI
    for (const [base, source, prefix] of [[R, "repo", ""], [H, "user", "~/"]]) {
        const dir = join(base, ".gemini");
        const settingsPath = join(dir, "settings.json");
        const settings = parseJsonc(safeRead(settingsPath));
        if (settings) {
            addMcpServers(graph, settings.mcpServers, settingsPath, source, undefined, "gemini");
            const names = [settings.context?.fileName ?? settings.contextFileName ?? []].flat();
            for (const name of names) {
                if (typeof name !== "string" || !name || isAbsolute(name) || name.split(/[\\/]/).includes("..")) continue;
                const path = join(source === "repo" ? R : dir, name);
                if (path === (source === "repo" ? join(R, "GEMINI.md") : join(dir, "GEMINI.md"))) continue;
                addInstructionFile(graph, path, source, `${prefix}${source === "repo" ? "" : ".gemini/"}${name}`, "gemini", "Gemini CLI context (settings)");
            }
        }
        scanSettingsHooks(graph, settingsPath, source, "gemini", `${prefix}.gemini/settings.json`);
        if (source === "user") addInstructionFile(graph, join(dir, "GEMINI.md"), "user", "~/.gemini/GEMINI.md", "gemini", "Gemini CLI user context");
        scanCommandsDir(graph, join(dir, "commands"), source, "gemini");
        for (const ext of listDir(join(dir, "extensions"))) {
            const manifestPath = join(dir, "extensions", ext, "gemini-extension.json");
            const manifest = parseJsonc(safeRead(manifestPath));
            if (!manifest) continue;
            graph.add("extension", manifest.name || ext, {
                id: `harness:gemini:${extensionNodeId(source, manifest.name || ext)}`,
                source,
                path: join(dir, "extensions", ext),
                description: manifest.description || "Gemini CLI extension",
                meta: { canvases: [], tools: [], harness: ["gemini"] },
            });
            addMcpServers(graph, manifest.mcpServers, manifestPath, source, manifest.name || ext, "gemini");
        }
    }

    // OpenAI Codex
    addInstructionFile(graph, join(H, ".codex", "AGENTS.md"), "user", "~/.codex/AGENTS.md", "codex", "Codex user instructions");
    scanCodexToml(graph, join(H, ".codex", "config.toml"), "user");
    scanCodexToml(graph, join(R, ".codex", "config.toml"), "repo");

    // Cursor
    addInstructionFile(graph, join(R, ".cursorrules"), "repo", ".cursorrules", "cursor", "Cursor legacy rules");
    scanRulesDir(graph, join(R, ".cursor", "rules"), "repo", "cursor");
    scanCommandsDir(graph, join(R, ".cursor", "commands"), "repo", "cursor");
    scanMcpFile(graph, join(R, ".cursor", "mcp.json"), "repo", undefined, "cursor");
    scanMcpFile(graph, join(H, ".cursor", "mcp.json"), "user", undefined, "cursor");

    // Windsurf
    addInstructionFile(graph, join(R, ".windsurfrules"), "repo", ".windsurfrules", "windsurf", "Windsurf legacy rules");
    scanRulesDir(graph, join(R, ".windsurf", "rules"), "repo", "windsurf");
    scanMcpFile(graph, join(H, ".codeium", "windsurf", "mcp_config.json"), "user", undefined, "windsurf");

    // Nested memory files
    const knownPaths = new Set([...graph.nodes.values()].filter((n) => n.kind === "instruction").map((n) => n.path));
    for (const rel of nestedInstructionFiles(R)) {
        const file = basename(rel);
        const path = join(R, rel);
        if (knownPaths.has(path)) continue;
        addInstructionFile(graph, path, "repo", rel, HARNESS_BY_FILE[file], "Directory-scoped instructions");
    }
}

function addStaticEdges(graph) {
    const agents = [...graph.nodes.values()].filter((n) => n.kind === "agent" && n.meta.custom);
    const skills = [...graph.nodes.values()].filter((n) => n.kind === "skill" && isCopilotComponent(n));
    for (const agent of agents) {
        const body = agent.meta.body || "";
        delete agent.meta.body;
        if (!isCopilotComponent(agent)) continue;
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
        for (const other of agents) {
            if (other === agent || other.label.length < 4 || other.source !== agent.source || !isCopilotComponent(other)) continue;
            if (new RegExp(`\\b${escapeRe(other.label)}\\b`).test(body)) graph.edge(agent.id, other.id, "mention");
        }
        for (const skill of skills) {
            if (!skill.name.includes("-") && skill.name.length < 8) continue;
            if (new RegExp(`(^|[^\\w-])${escapeRe(skill.name)}([^\\w-]|$)`, "i").test(body)) graph.edge(agent.id, skill.id, "mention");
        }
    }
}

function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function scanHarness(cwd, { requireRepoRoot = false } = {}) {
    const repo = resolveRepo(cwd);
    if (requireRepoRoot && realpathSync(repo.root) !== realpathSync(cwd)) {
        throw new Error("Open the repository root as a workspace folder to map it.");
    }
    const graph = new Graph();
    const R = repo.root;

    graph.add("session", "session", { source: "builtin", label: "Session", description: "Main agent (you + Copilot)" });

    // Instructions (repo first so it wins on name clashes).
    for (const [rel, label, harness] of [
        [".github/copilot-instructions.md", "copilot-instructions.md", "copilot"],
        ["AGENTS.md", "AGENTS.md", "shared"],
        ["CLAUDE.md", "CLAUDE.md", ["claude", "copilot"]],
        ["GEMINI.md", "GEMINI.md", ["gemini", "copilot"]],
    ]) {
        if (existsSync(join(R, rel))) graph.add("instruction", `repo-${label}`, { source: "repo", path: join(R, rel), label, description: "Always loaded", meta: { always: true, harness: [].concat(harness) } });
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
            meta: { applyTo: fm.applyTo || "", harness: ["copilot"] },
        });
    }
    if (existsSync(join(COPILOT_HOME, "copilot-instructions.md"))) {
        graph.add("instruction", "user-copilot-instructions.md", {
            source: "user",
            path: join(COPILOT_HOME, "copilot-instructions.md"),
            label: "copilot-instructions.md",
            description: "Personal, always loaded",
            meta: { always: true, harness: ["copilot"] },
        });
    }

    // Repo
    scanAgentsDir(graph, join(R, ".github", "agents"), "repo");
    for (const [d, h] of [[".github/skills", "copilot"], [".claude/skills", ["claude", "copilot"]], [".agents/skills", "shared"]]) scanSkillsDir(graph, join(R, d), "repo", undefined, h);
    for (const [f, h] of [[".mcp.json", "shared"], [".github/mcp.json", "copilot"], [".vscode/mcp.json", "copilot"], [".copilot/mcp.json", "copilot"]]) scanMcpFile(graph, join(R, f), "repo", undefined, h);
    scanHooksDir(graph, join(R, ".github", "hooks"), "repo");
    scanExtensionsDir(graph, join(R, ".github", "extensions"), "repo");

    // User
    scanAgentsDir(graph, join(COPILOT_HOME, "agents"), "user");
    scanSkillsDir(graph, join(COPILOT_HOME, "skills"), "user");
    scanSkillsDir(graph, join(homedir(), ".agents", "skills"), "user", undefined, "shared");
    scanMcpFile(graph, join(COPILOT_HOME, "mcp-config.json"), "user");
    scanHooksDir(graph, join(COPILOT_HOME, "hooks"), "user");
    scanExtensionsDir(graph, join(COPILOT_HOME, "extensions"), "user");

    scanPlugins(graph);
    scanOtherHarnesses(graph, R);

    for (const [name, description] of BUILTIN_AGENTS) graph.add("agent", name, { source: "builtin", description, meta: { harness: ["copilot"] } });
    for (const [name, description] of BUILTIN_MCP) graph.add("mcp", name, { source: "builtin", description, meta: { harness: ["copilot"] } });

    addStaticEdges(graph);

    return {
        repo,
        scannedAt: new Date().toISOString(),
        nodes: [...graph.nodes.values()],
        edges: [...graph.edges.values()],
    };
}

