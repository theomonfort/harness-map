// Extension: harness-map
// Canvas that maps a repository's Copilot harness (agents, skills, MCP servers,
// instructions, hooks, extensions) and highlights what this session is using.

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { joinSession, createCanvas, CanvasError } from "@microsoft/copilot-sdk/extension";
import { scanHarness, resolveRepo, nodeId, extensionNodeId, norm } from "./scan.mjs";
import { loadHistory, loadSessionUsage, saveSessionUsage } from "./usage.mjs";
import { createInstructionTracker, editedPaths, readPaths, priorSystemPrompts, priorEvents } from "./instructions.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SESSION_NODE = "session:session";
const BUILTIN_AGENT_ALIASES = { "general purpose": "general-purpose", "code review": "code-review" };

const sessionCwd = process.cwd();
const ownRepo = resolveRepo(sessionCwd);

// ---- live tracking (only for the session's own repo) -------------------------

let sessionId = "unknown";
let usage = null; // persisted this-session usage
const turnActive = new Set(); // node ids and "from|to" edge keys touched since the last user message
const runningAgents = new Map(); // task toolCallId -> agent node id
const agentIdToNode = new Map(); // sub-agent instance id -> agent node id
const taskTargets = new Map(); // task toolCallId -> agent node id (before start)
let selectedAgent = null;
let model = null;
let saveTimer = null;
const instr = createInstructionTracker(ownRepo.root || sessionCwd);
const inForce = new Set(); // always-loaded instructions present in the main system prompt
const instrTurn = new Set(); // "caller|id" instruction touches already counted this turn

function touchInstruction(id, caller, extra) {
    const key = `${caller}|${id}`;
    if (instrTurn.has(key)) return;
    instrTurn.add(key);
    touch(id, caller, extra);
}

// ---- extension usage: canvases opened/driven, open panels, declared tools -----------

const CANVAS_TOOLS = new Set(["open_canvas", "invoke_canvas_action", "list_canvas_capabilities", "close_canvas"]);
const scannedCanvasOwners = new Map(); // canvasId -> Set<extension node id>
const observedCanvasOwners = new Map(); // canvasId -> Set<extension node id>
const instanceOwner = new Map(); // canvas instanceId -> extension node id
const toolOwner = new Map(); // tool name -> Set<extension node id>
const knownExtensions = new Map(); // extension node id -> source
const runtimeExtensionOwners = new Map(); // runtime source/name -> Set<extension node id>
const scanCache = new Map();
const historyCache = new Map();

function scanFor(repoPath) {
    const key = repoPath || sessionCwd;
    if (!scanCache.has(key)) scanCache.set(key, scanHarness(key));
    return scanCache.get(key);
}

function addOwner(map, key, id) {
    if (!key || !id) return;
    const owners = map.get(key) || new Set();
    owners.add(id);
    map.set(key, owners);
}

function loadExtensionMap() {
    scannedCanvasOwners.clear();
    toolOwner.clear();
    knownExtensions.clear();
    runtimeExtensionOwners.clear();
    for (const n of scanFor(sessionCwd).nodes) {
        if (n.kind !== "extension") continue;
        knownExtensions.set(n.id, n.source);
        const key = `${n.source}:${norm(n.name)}`;
        addOwner(runtimeExtensionOwners, key, n.id);
        if (n.source === "repo") addOwner(runtimeExtensionOwners, `project:${norm(n.name)}`, n.id);
        for (const c of n.meta?.canvases || []) addOwner(scannedCanvasOwners, c, n.id);
        for (const t of n.meta?.tools || []) addOwner(toolOwner, t, n.id);
    }
    if (usage && migrateExtensionUsage(usage, [...knownExtensions.keys()])) scheduleSave();
}

function extensionNode(extensionId) {
    const parts = String(extensionId || "").split(":");
    const source = parts[0];
    const name = norm(parts.at(-1));
    const sourceKey = { project: "repo", repo: "repo", user: "user", plugin: "plugin", session: "session" }[source];
    if (!sourceKey || !name) return null;
    const runtimeKey = `${source}:${name}`;
    const candidates = runtimeExtensionOwners.get(runtimeKey);
    if (candidates?.size === 1) return candidates.values().next().value;
    if (candidates?.size > 1) return null;
    return extensionNodeId(sourceKey, name);
}

function touchExtension(extensionId, caller) {
    const id = extensionNode(extensionId);
    if (!id) return null;
    const source = id.split(":")[1];
    const extra = knownExtensions.has(id) ? undefined : ["extension", String(extensionId).split(":").at(-1), { source: source === "repo" ? "repo" : source }];
    touchInstruction(id, caller, extra);
    return id;
}

function openCanvasExtensions(text) {
    const out = [];
    for (const line of String(text || "").split("\n")) {
        if (!line.includes('type="extension"') || !line.includes('panel="open"')) continue;
        const ext = line.match(/\bextension="([^"]+)"/)?.[1];
        if (!ext) continue;
        out.push(ext);
        const id = extensionNode(ext);
        const canvas = line.match(/\bcanvas="([^"]+)"/)?.[1];
        const instance = line.match(/\binstance="([^"]+)"/)?.[1];
        if (canvas) addOwner(observedCanvasOwners, canvas, id);
        if (instance && id) instanceOwner.set(instance, id);
    }
    return out;
}

function resolveCanvasOwner(canvasId, instanceId) {
    if (instanceId && instanceOwner.has(instanceId)) return instanceOwner.get(instanceId);
    const owners = new Set([
        ...(scannedCanvasOwners.get(canvasId) || []),
        ...(observedCanvasOwners.get(canvasId) || []),
    ]);
    return owners.size === 1 ? owners.values().next().value : null;
}

function mergeUsageEntry(target, source) {
    target.count = (target.count || 0) + (source.count || 0);
    if (!target.first || (source.first && source.first < target.first)) target.first = source.first;
    if (!target.last || (source.last && source.last > target.last)) target.last = source.last;
}

function migrateExtensionUsage(data, extensionIds) {
    const byName = new Map();
    for (const id of extensionIds) {
        const name = id.split(":").at(-1);
        const ids = byName.get(name) || [];
        ids.push(id);
        byName.set(name, ids);
    }
    const aliases = new Map();
    for (const [name, ids] of byName) {
        if (ids.length === 1) aliases.set(`extension:${name}`, ids[0]);
    }
    let changed = false;
    for (const [oldId, newId] of aliases) {
        if (data.nodes?.[oldId]) {
            const target = data.nodes[newId] ||= { count: 0, first: null, last: null };
            mergeUsageEntry(target, data.nodes[oldId]);
            delete data.nodes[oldId];
            changed = true;
        }
        if (data.extraNodes?.[oldId]) {
            delete data.extraNodes[oldId];
            changed = true;
        }
    }
    for (const [key, value] of Object.entries(data.edges || {})) {
        const separator = key.indexOf("|");
        if (separator < 0) continue;
        const from = aliases.get(key.slice(0, separator)) || key.slice(0, separator);
        const to = aliases.get(key.slice(separator + 1)) || key.slice(separator + 1);
        const nextKey = `${from}|${to}`;
        if (nextKey === key) continue;
        const target = data.edges[nextKey] ||= { count: 0, last: null };
        target.count = (target.count || 0) + (value.count || 0);
        if (!target.last || (value.last && value.last > target.last)) target.last = value.last;
        delete data.edges[key];
        changed = true;
    }
    return changed;
}

function scheduleSave() {
    if (saveTimer) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        saveTimer = null;
        try {
            saveSessionUsage(ownRepo, usage);
        } catch {
            /* best effort */
        }
    }, 400);
}

function agentNodeFor(name) {
    const n = norm(BUILTIN_AGENT_ALIASES[String(name || "").toLowerCase()] || name);
    return n ? `agent:${n}` : null;
}

function callerOf(event) {
    const agentId = event.agentId;
    if (!agentId) return SESSION_NODE;
    if (agentIdToNode.has(agentId)) return agentIdToNode.get(agentId);
    // Bind an unknown sub-agent instance only when the attribution is unambiguous.
    if (runningAgents.size === 1) {
        const only = [...runningAgents.values()][0];
        agentIdToNode.set(agentId, only);
        return only;
    }
    return SESSION_NODE;
}

function rememberExtra(id, kind, name, info = {}) {
    if (!usage.extraNodes[id]) {
        usage.extraNodes[id] = { id, kind, name, label: info.label || name, source: info.source || "runtime", plugin: info.plugin, description: info.description || "" };
    }
}

function touch(id, caller, extra) {
    if (!id || !usage) return;
    if (extra) rememberExtra(id, ...extra);
    const now = new Date().toISOString();
    const u = (usage.nodes[id] ||= { count: 0, first: now, last: now });
    u.count += 1;
    u.last = now;
    turnActive.add(id);
    if (caller && caller !== id) {
        const e = (usage.edges[`${caller}|${id}`] ||= { count: 0, last: now });
        e.count += 1;
        e.last = now;
        turnActive.add(`${caller}|${id}`);
    }
    scheduleSave();
    broadcastAll();
}

function onEvent(event) {
    if (!usage) return;
    const d = event.data || {};
    switch (event.type) {
        case "user.message":
            turnActive.clear();
            instrTurn.clear();
            for (const id of inForce) touchInstruction(id, SESSION_NODE);
            for (const ext of openCanvasExtensions(d.transformedContent || d.content)) touchExtension(ext, SESSION_NODE);
            broadcastAll();
            break;
        case "session.canvas.recorded": {
            const id = touchExtension(d.extensionId, SESSION_NODE);
            if (id && d.canvasId) addOwner(observedCanvasOwners, d.canvasId, id);
            if (id && d.instanceId) instanceOwner.set(d.instanceId, id);
            break;
        }
        case "system.message": {
            const caller = callerOf(event);
            for (const id of instr.inPrompt(d.content)) {
                if (caller === SESSION_NODE && instr.isAlways(id)) inForce.add(id);
                touchInstruction(id, caller);
            }
            break;
        }
        case "system.notification": {
            if (d.kind?.type !== "instruction_discovered") break;
            const found = instr.discovered(d.kind.sourcePath, d.kind.description);
            touchInstruction(found.id, callerOf(event), found.label ? ["instruction", found.label, { source: "repo", description: found.description }] : undefined);
            break;
        }
        case "session.idle":
            turnActive.clear();
            for (const id of runningAgents.values()) turnActive.add(id);
            broadcastAll();
            break;
        case "subagent.selected": {
            if (event.agentId) break; // emitted inside a sub-agent; already tracked via task/subagent.started
            const id = agentNodeFor(d.agentName || d.agentDisplayName);
            selectedAgent = id;
            if (id) touch(id, SESSION_NODE, ["agent", d.agentDisplayName || d.agentName, { source: "runtime" }]);
            break;
        }
        case "subagent.deselected":
            if (event.agentId) break;
            selectedAgent = null;
            broadcastAll();
            break;
        case "tool.execution_start": {
            if (d.model) model = d.model;
            const caller = callerOf(event);
            for (const p of readPaths(d.toolName, d.arguments || {})) for (const id of instr.readBy(p)) touchInstruction(id, caller);
            for (const p of editedPaths(d.toolName, d.arguments || {})) for (const id of instr.appliesTo(p)) touchInstruction(id, caller);
            const args = d.arguments || {};
            if (CANVAS_TOOLS.has(d.toolName)) {
                const id = args.extensionId ? extensionNode(args.extensionId) : resolveCanvasOwner(args.canvasId, args.instanceId);
                if (id) touchInstruction(id, caller);
                break;
            }
            const toolOwners = toolOwner.get(d.toolName);
            if (toolOwners?.size === 1) {
                touchInstruction(toolOwners.values().next().value, caller);
                break;
            }
            const server = d.mcpConfigServerName || d.mcpServerName;
            if (server) {
                const src = { user: "user", workspace: "repo", plugin: "plugin", builtin: "builtin" }[d.mcpConfigSource] || "runtime";
                touch(nodeId("mcp", server), caller, ["mcp", server, { source: src, label: d.mcpServerDisplayName || server }]);
            } else if (d.toolName === "task") {
                const args = d.arguments || {};
                const id = agentNodeFor(args.agent_type);
                if (id) {
                    taskTargets.set(d.toolCallId, id);
                    touch(id, caller, ["agent", args.agent_type, { source: "runtime" }]);
                }
            }
            break;
        }
        case "skill.invoked": {
            const src = { project: "repo", inherited: "repo", "personal-copilot": "user", "personal-agents": "user", plugin: "plugin", builtin: "builtin" }[d.source] || "runtime";
            touch(nodeId("skill", d.name), callerOf(event), ["skill", d.name, { source: src, plugin: d.pluginName, description: d.description }]);
            break;
        }
        case "subagent.started": {
            const guess = agentNodeFor(d.agentType || d.agentName);
            let id = taskTargets.get(d.toolCallId);
            let counted = !!id;
            if (!id && guess) {
                // The task call may carry a different id than the sub-agent; match by target.
                const pending = [...taskTargets.entries()].find(([, v]) => v === guess);
                if (pending) {
                    taskTargets.delete(pending[0]);
                    counted = true;
                }
                id = guess;
            }
            if (!id) break;
            runningAgents.set(d.toolCallId, id);
            if (event.agentId) agentIdToNode.set(event.agentId, id);
            if (!counted) touch(id, callerOf(event), ["agent", d.agentDisplayName || d.agentName, { source: "runtime" }]);
            else broadcastAll();
            break;
        }
        case "subagent.completed":
        case "subagent.failed":
            runningAgents.delete(d.toolCallId);
            taskTargets.delete(d.toolCallId);
            broadcastAll();
            break;
        default:
            break;
    }
}

// ---- state for the canvas ---------------------------------------------------------

function buildState(repoPath) {
    const cachedScan = scanFor(repoPath || sessionCwd);
    const scan = { ...cachedScan, nodes: cachedScan.nodes.map((node) => ({ ...node, sources: [...node.sources], meta: { ...node.meta } })) };
    const isOwn = scan.repo.key === ownRepo.key;
    const historyKey = `${scan.repo.key}|${isOwn ? sessionId : ""}`;
    if (!historyCache.has(historyKey)) historyCache.set(historyKey, loadHistory(scan.repo, isOwn ? sessionId : null));
    const history = historyCache.get(historyKey);
    migrateExtensionUsage(history, scan.nodes.filter((n) => n.kind === "extension").map((n) => n.id));
    if (isOwn && usage) migrateExtensionUsage(usage, scan.nodes.filter((n) => n.kind === "extension").map((n) => n.id));
    const known = new Set(scan.nodes.map((n) => n.id));
    const extras = { ...history.extraNodes, ...(isOwn && usage ? usage.extraNodes : {}) };
    for (const [id, n] of Object.entries(extras)) {
        if (!known.has(id)) {
            scan.nodes.push({ ...n, sources: [n.source], meta: {} });
            known.add(id);
        }
    }
    return {
        ...scan,
        sessionId,
        live: isOwn
            ? {
                  tracking: true,
                  model,
                  selectedAgent,
                  running: [...new Set(runningAgents.values())],
                  turn: [...turnActive],
                  nodes: usage?.nodes || {},
                  edges: usage?.edges || {},
              }
            : { tracking: false, running: [], turn: [], nodes: {}, edges: {} },
        history: { sessions: history.sessions, nodes: history.nodes, edges: history.edges },
    };
}

// ---- per-instance loopback servers with SSE --------------------------------------

const servers = new Map(); // instanceId -> { server, url, repoPath, clients:Set }

function send(res, state) {
    res.write(`data: ${JSON.stringify(state)}\n\n`);
}

let broadcastTimer = null;
function broadcastAll() {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
        broadcastTimer = null;
        for (const entry of servers.values()) {
            if (!entry.clients.size) continue;
            let state;
            try {
                state = buildState(entry.repoPath);
            } catch {
                continue;
            }
            for (const res of entry.clients) send(res, state);
        }
    }, 120);
}

async function startServer(entry) {
    const server = createServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        if (url.pathname === "/events") {
            res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
            entry.clients.add(res);
            try {
                send(res, buildState(entry.repoPath));
            } catch (err) {
                res.write(`event: failure\ndata: ${JSON.stringify(String(err?.message || err))}\n\n`);
            }
            const ping = setInterval(() => res.write(": ping\n\n"), 25000);
            req.on("close", () => {
                clearInterval(ping);
                entry.clients.delete(res);
            });
            return;
        }
        if (url.pathname === "/state") {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(buildState(entry.repoPath)));
            return;
        }
        if (url.pathname === "/refresh" && req.method === "POST") {
            broadcastAll();
            res.end("ok");
            return;
        }
        if (url.pathname === "/") {
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(readFileSync(join(HERE, "ui.html"), "utf8"));
            return;
        }
        res.statusCode = 404;
        res.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    entry.server = server;
    entry.url = `http://127.0.0.1:${port}/`;
}

function summarize(state) {
    const label = (id) => state.nodes.find((n) => n.id === id)?.label || id;
    const byKind = {};
    for (const n of state.nodes) (byKind[n.kind] ||= []).push(`${n.label} [${n.source}${n.plugin ? `:${n.plugin}` : ""}]`);
    return {
        repo: state.repo,
        tracking: state.live.tracking,
        counts: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, v.length])),
        nodes: byKind,
        staticEdges: state.edges.map((e) => `${e.from} -> ${e.to} (${e.why})`),
        runningNow: state.live.running.map(label),
        usedThisTurn: state.live.turn.filter((x) => !x.includes("|")).map(label),
        usedThisSession: Object.fromEntries(Object.entries(state.live.nodes).map(([id, u]) => [id, u.count])),
        sessionEdges: Object.keys(state.live.edges),
        earlierSessions: state.history.sessions,
        usedEarlier: Object.fromEntries(Object.entries(state.history.nodes).map(([id, u]) => [id, { count: u.count, last: u.last }])),
    };
}

const session = await joinSession({
    canvases: {
        definitions: [
            createCanvas({
                id: "harness-map",
                displayName: "Harness Map",
                description: "Diagram of a repo's Copilot harness (agents, skills, MCP, instructions) highlighting what the session uses.",
                inputSchema: {
                    type: "object",
                    properties: {
                        repoPath: { type: "string", description: "Absolute path of another local repo to map. Defaults to the session's repo (live tracking only applies there)." },
                    },
                    additionalProperties: false,
                },
                actions: [
                    {
                        name: "get_state",
                        description: "Return the harness inventory, static edges and usage (now, this session, earlier sessions).",
                        handler: async (ctx) => summarize(buildState(servers.get(ctx.instanceId)?.repoPath)),
                    },
                    {
                        name: "refresh",
                        description: "Rescan the harness files and push the update to the canvas.",
                        handler: async (ctx) => {
                            if (!servers.has(ctx.instanceId)) throw new CanvasError("not_open", "Canvas instance is not open.");
                            instr.reload();
                            scanCache.clear();
                            historyCache.clear();
                            loadExtensionMap();
                            broadcastAll();
                            return { refreshed: true };
                        },
                    },
                ],
                open: async (ctx) => {
                    const repoPath = ctx.input?.repoPath || undefined;
                    let entry = servers.get(ctx.instanceId);
                    if (!entry) {
                        entry = { repoPath, clients: new Set() };
                        await startServer(entry);
                        servers.set(ctx.instanceId, entry);
                    } else if (entry.repoPath !== repoPath) {
                        entry.repoPath = repoPath;
                        broadcastAll();
                    }
                    const repo = resolveRepo(repoPath || sessionCwd);
                    return { title: `Harness: ${repo.name}`, url: entry.url };
                },
                onClose: async (ctx) => {
                    const entry = servers.get(ctx.instanceId);
                    if (!entry) return;
                    servers.delete(ctx.instanceId);
                    for (const res of entry.clients) res.end();
                    await new Promise((resolve) => entry.server.close(() => resolve()));
                },
            }),
        ],
    },
});

sessionId = session.sessionId || "unknown";
usage = loadSessionUsage(ownRepo, sessionId);
loadExtensionMap();
// Canvases opened before this process started.
for (const e of priorEvents(sessionId, ["session.canvas.recorded", "user.message"])) {
    if (e.agentId) continue;
        const exts = e.type === "user.message" ? openCanvasExtensions(e.data?.transformedContent || e.data?.content) : [e.data?.extensionId];
    for (const ext of exts) {
        const id = extensionNode(ext);
        if (!id) continue;
        if (e.type === "session.canvas.recorded") {
            if (e.data.canvasId) addOwner(observedCanvasOwners, e.data.canvasId, id);
            if (e.data.instanceId) instanceOwner.set(e.data.instanceId, id);
        }
    }
}
// System prompts sent before this process started (e.g. after a reload).
for (const prompt of priorSystemPrompts(sessionId)) {
    if (prompt.agentId) continue;
    for (const id of instr.inPrompt(prompt.content)) {
        if (!instr.isAlways(id)) continue;
        inForce.add(id);
    }
}
// Keep this extension eager: its session.on observer must run before canvas activation.
session.on(onEvent);
