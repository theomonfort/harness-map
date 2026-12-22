// Usage persistence. One JSON file per (repo, session) so concurrent sessions
// never write the same file; history is the merge of all files for a repo.

import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { COPILOT_HOME } from "./scan.mjs";

export const ARTIFACTS_DIR = join(COPILOT_HOME, "extensions", "harness-map", "artifacts", "usage");
// Per-session onPreToolUse records, tailed by the VS Code panel next to events.jsonl.
export const CALLS_DIR = join(COPILOT_HOME, "extensions", "harness-map", "artifacts", "calls");
const CALLS_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const CALLS_MAX_BYTES = 2 * 1024 * 1024;

// Appends records off the tool-call path, in order. Failures only stop recording.
export function createCallLog(sessionId, { dir = CALLS_DIR, now = Date.now } = {}) {
    const file = join(dir, `${sessionId}.jsonl`);
    let size = 0, chain = mkdir(dir, { recursive: true })
        .then(() => stat(file).then((s) => { size = s.size; }, () => {}))
        .then(async () => {
            for (const name of await readdir(dir)) {
                if (!name.endsWith(".jsonl") || name === `${sessionId}.jsonl`) continue;
                const path = join(dir, name);
                try {
                    if (now() - (await stat(path)).mtimeMs > CALLS_MAX_AGE_MS) await unlink(path);
                } catch {
                    // Another session may prune it at the same time.
                }
            }
        })
        .catch(() => { size = Infinity; });
    return {
        file,
        append(record) {
            const line = JSON.stringify(record) + "\n";
            chain = chain.then(async () => {
                if (size + line.length > CALLS_MAX_BYTES) return;
                size += line.length;
                await appendFile(file, line);
            }).catch(() => { size = Infinity; });
            return chain;
        },
    };
}

function repoDir(repoHash) {
    return join(ARTIFACTS_DIR, repoHash);
}

// This session's records written before a reload, so the tracker does not count them again.
export function readCallLog(sessionId, { dir = CALLS_DIR } = {}) {
    let text;
    try {
        text = readFileSync(join(dir, `${sessionId}.jsonl`), "utf8");
    } catch {
        return [];
    }
    const out = [];
    for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
            out.push(JSON.parse(line));
        } catch {
            // A partially written line should not hide the others.
        }
    }
    return out;
}

export function emptyUsage(repo, sessionId) {
    return { repoKey: repo.key, repoName: repo.name, sessionId, updatedAt: null, nodes: {}, edges: {}, extraNodes: {} };
}

export function loadSessionUsage(repo, sessionId) {
    try {
        const data = JSON.parse(readFileSync(join(repoDir(repo.hash), `${sessionId}.json`), "utf8"));
        return { ...emptyUsage(repo, sessionId), ...data };
    } catch {
        return emptyUsage(repo, sessionId);
    }
}

export function saveSessionUsage(repo, usage) {
    const dir = repoDir(repo.hash);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${usage.sessionId}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    usage.updatedAt = new Date().toISOString();
    writeFileSync(tmp, JSON.stringify(usage, null, 2));
    renameSync(tmp, file);
}

// The inventory is the current scan. Runtime-only nodes from this session are kept
// (flagged) for activity views; past sessions' extra nodes and history entries for
// components that no longer exist are left out of the state but stay on disk.
export function currentHarness(scanNodes, history, sessionExtras = {}) {
    const current = new Set(scanNodes.map((n) => n.id));
    const nodes = [...scanNodes];
    const known = new Set(current);
    for (const [id, n] of Object.entries(sessionExtras)) {
        if (known.has(id)) continue;
        nodes.push({ ...n, sources: [n.source], meta: {}, runtimeOnly: true });
        known.add(id);
    }
    return {
        nodes,
        history: {
            sessions: history.sessions,
            nodes: Object.fromEntries(Object.entries(history.nodes).filter(([id]) => current.has(id))),
            edges: Object.fromEntries(Object.entries(history.edges).filter(([key]) => key.split("|").every((id) => current.has(id)))),
        },
    };
}

// Merge every other session's usage for this repo.
export function loadHistory(repo, excludeSessionId) {
    const history = { sessions: 0, nodes: {}, edges: {}, extraNodes: {} };
    let files = [];
    try {
        files = readdirSync(repoDir(repo.hash)).filter((f) => f.endsWith(".json"));
    } catch {
        return history;
    }
    for (const file of files) {
        if (file === `${excludeSessionId}.json`) continue;
        let data;
        try {
            data = JSON.parse(readFileSync(join(repoDir(repo.hash), file), "utf8"));
        } catch {
            continue;
        }
        history.sessions += 1;
        for (const [id, u] of Object.entries(data.nodes || {})) {
            const h = (history.nodes[id] ||= { count: 0, last: null, sessions: 0 });
            h.count += u.count || 0;
            h.sessions += 1;
            if (!h.last || u.last > h.last) h.last = u.last;
        }
        for (const [key, u] of Object.entries(data.edges || {})) {
            const h = (history.edges[key] ||= { count: 0, last: null });
            h.count += u.count || 0;
            if (!h.last || u.last > h.last) h.last = u.last;
        }
        Object.assign(history.extraNodes, data.extraNodes || {});
    }
    return history;
}
