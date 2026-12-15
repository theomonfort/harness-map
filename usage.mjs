// Usage persistence. One JSON file per (repo, session) so concurrent sessions
// never write the same file; history is the merge of all files for a repo.

import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COPILOT_HOME } from "./scan.mjs";

export const ARTIFACTS_DIR = join(COPILOT_HOME, "extensions", "harness-map", "artifacts", "usage");

function repoDir(repoHash) {
    return join(ARTIFACTS_DIR, repoHash);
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
