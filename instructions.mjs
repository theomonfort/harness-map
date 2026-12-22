// Instruction tracking: works out which instruction files are in force or read.
import { readFileSync, existsSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { COPILOT_HOME, isCopilotComponent, nodeId, parseFrontmatter, scanHarness } from "./scan.mjs";

function globToRegExp(glob) {
    let re = "";
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === "*") {
            if (glob[i + 1] === "*") {
                i++;
                if (glob[i + 1] === "/") {
                    i++;
                    re += "(?:.*/)?";
                } else re += ".*";
            } else re += "[^/]*";
        } else if (c === "?") re += "[^/]";
        else if (c === "{") re += "(?:";
        else if (c === "}") re += ")";
        else if (c === "," && re.includes("(?:")) re += "|";
        else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`^${re}$`);
}

function splitGlobs(applyTo) {
    // Split on commas outside of braces.
    const out = [];
    let depth = 0;
    let cur = "";
    for (const c of String(applyTo || "")) {
        if (c === "{") depth++;
        if (c === "}") depth--;
        if (c === "," && depth === 0) {
            out.push(cur.trim());
            cur = "";
        } else cur += c;
    }
    if (cur.trim()) out.push(cur.trim());
    return out.map((g) => g.replace(/^\.?\//, "")).filter(Boolean);
}

function fingerprints(path) {
    let text;
    try {
        text = readFileSync(path, "utf8");
    } catch {
        return [];
    }
    const body = parseFrontmatter(text).body ?? text;
    return body
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length >= 24 && !/^[#>`|-]+$/.test(l))
        .slice(0, 4);
}

export function createInstructionTracker(repoRoot) {
    let entries = [];

    function load() {
        const scan = scanHarness(repoRoot);
        entries = scan.nodes
            .filter((n) => n.kind === "instruction")
            .map((n) => ({
                id: n.id,
                path: n.path,
                always: !!n.meta?.always,
                globs: splitGlobs(n.meta?.applyTo).map(globToRegExp),
                prints: isCopilotComponent(n) ? fingerprints(n.path) : [],
            }));
    }
    load();

    const rel = (p) => {
        if (!p) return null;
        const abs = isAbsolute(p) ? p : join(repoRoot, p);
        const r = relative(repoRoot, abs);
        return r.startsWith("..") ? null : r.split(sep).join("/");
    };

    return {
        reload: load,
        // Instructions whose text appears in a system/developer prompt.
        inPrompt(content) {
            if (!content) return [];
            return entries.filter((e) => e.prints.length && e.prints.some((f) => content.includes(f))).map((e) => e.id);
        },
        // Instruction files the agent opened directly.
        readBy(path) {
            if (!path) return [];
            const abs = isAbsolute(path) ? path : join(repoRoot, path);
            return entries.filter((e) => e.path === abs).map((e) => e.id);
        },
        // Path-scoped instructions whose applyTo matches an edited file.
        appliesTo(path) {
            const r = rel(path);
            if (!r) return [];
            return entries.filter((e) => e.globs.some((g) => g.test(r))).map((e) => e.id);
        },
        isAlways: (id) => entries.some((e) => e.id === id && e.always),
        // Nested AGENTS.md etc. reported by the runtime.
        discovered(sourcePath, description) {
            const abs = isAbsolute(sourcePath) ? sourcePath : join(repoRoot, sourcePath);
            const known = entries.find((e) => e.path === abs);
            if (known) return { id: known.id };
            const r = rel(abs) || sourcePath;
            return { id: nodeId("instruction", `repo-${r}`), label: r, description: description || "Discovered while reading files" };
        },
    };
}

// Files touched by an edit-style tool call.
export function editedPaths(toolName, args = {}) {
    const paths = [];
    if (["edit", "create", "write", "str_replace_editor", "replace_string_in_file", "create_file"].includes(toolName)) {
        for (const k of ["path", "filePath", "file_path"]) if (typeof args[k] === "string") paths.push(args[k]);
    }
    if (toolName === "apply_patch" && typeof (args.input ?? args.patch) === "string") {
        for (const m of String(args.input ?? args.patch).matchAll(/^\*\*\* (?:Update|Add) File: (.+)$/gm)) paths.push(m[1].trim());
    }
    return paths;
}

export function readPaths(toolName, args = {}) {
    if (!["view", "read", "read_file", "readFile", "vscode_readFile", "copilot_readFile", "rtk"].includes(toolName)) return [];
    return [args.path, args.filePath, args.file_path, args.uri].flatMap((value) => {
        if (typeof value !== "string" || !value) return [];
        if (!value.startsWith("file:")) return [value];
        try {
            return [fileURLToPath(value)];
        } catch {
            return [];
        }
    });
}

function readPriorEvents(sessionId, shouldRead) {
    const file = join(COPILOT_HOME, "session-state", sessionId, "events.jsonl");
    if (!existsSync(file)) return [];
    let lines;
    try {
        lines = readFileSync(file, "utf8").split("\n");
    } catch {
        return [];
    }
    const out = [];
    for (const line of lines) {
        if (!shouldRead(line)) continue;
        try {
            const e = JSON.parse(line);
            if (e && typeof e === "object") out.push(e);
        } catch {
            // A partially written or malformed event should not hide later events.
        }
    }
    return out;
}

// Read events already emitted before the extension (re)started.
export function priorEvents(sessionId, types) {
    const wanted = new Set(types);
    return readPriorEvents(sessionId, (line) => types.some((type) => line.includes(`"${type}"`)))
        .filter((event) => wanted.has(event.type));
}

export function priorSystemPrompts(sessionId) {
    return readPriorEvents(sessionId, (line) => line.includes('"system.message"'))
        .filter((event) => event.type === "system.message")
        .map((event) => ({ content: event.data?.content || "", agentId: event.agentId }));
}
