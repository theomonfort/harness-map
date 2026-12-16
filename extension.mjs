// Extension: harness-map
// Canvas that maps a repository's Copilot harness (agents, skills, MCP servers,
// instructions, hooks, extensions) and highlights what this session is using.

import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, dirname, isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { joinSession, createCanvas, CanvasError } from "@microsoft/copilot-sdk/extension";
import { scanHarness, resolveRepo, nodeId, extensionNodeId, isCopilotComponent, norm } from "./scan.mjs";
import { currentHarness, loadHistory, loadSessionUsage, saveSessionUsage } from "./usage.mjs";
import { createInstructionTracker, editedPaths, readPaths, priorEvents } from "./instructions.mjs";
import { createFusionTracker, FUSION_EVENTS } from "./fusion.mjs";
import { createWorkflowService, parseGitHubRemote, workflowDefinition } from "./workflows.mjs";
import { createCloudAgentService } from "./cloud.mjs";
import { architectureDocument, startArchitectureServer } from "./architecture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SESSION_NODE = "session:session";
const BUILTIN_AGENT_ALIASES = { "general purpose": "general-purpose", "code review": "code-review" };

const sessionCwd = process.cwd();
const ownRepo = resolveRepo(sessionCwd);

// ---- live tracking (only for the session's own repo) -------------------------

let sessionId = "unknown";
let usage = null; // persisted this-session usage
const turnActive = new Set(); // node ids and "from|to" edge keys touched since the last user message
const turnUsage = new Set(); // same shape as turnActive, excluding passive canvas presence
const runningAgents = new Map(); // task toolCallId -> agent node id
const agentIdToNode = new Map(); // sub-agent instance id -> agent node id
const taskTargets = new Map(); // task toolCallId -> agent node id (before start)
const taskCallers = new Map(); // task toolCallId -> parent actor
const runningParents = new Map(); // running task toolCallId -> parent actor
let rootProcessing = false;
let replaying = false;
let selectedAgent = null;
let model = null;
let saveTimer = null;
const instr = createInstructionTracker(ownRepo.root || sessionCwd);
const inForce = new Set(); // always-loaded instructions present in the main system prompt
const instrTurn = new Set(); // "caller|id" instruction touches already counted this turn
const matchingInstructions = new Set();
const fusion = createFusionTracker();
let fusionSelectionRequest = 0;

async function refreshFusionSelection() {
    const request = ++fusionSelectionRequest;
    let current;
    try {
        current = await session.rpc.model.getCurrent();
    } catch {
        // Older runtimes may not expose a model snapshot.
    }
    if (request === fusionSelectionRequest && fusion.setSelection(current)) broadcastAll();
}

function touchInstruction(id, caller, extra, contextOnly = false) {
    if (!id) return;
    const key = `${caller}|${id}`;
    if (instrTurn.has(key)) {
        if (!contextOnly && !turnUsage.has(key)) {
            markTurn(turnUsage, id, caller);
            broadcastAll();
        }
        return;
    }
    instrTurn.add(key);
    touch(id, caller, extra, contextOnly);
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
const repoUrls = new Map();

// Built from the parsed origin so credentials in the remote never reach the canvas.
function repoWebUrl(root) {
    if (!repoUrls.has(root)) {
        let url = null;
        try {
            const remote = execFileSync("git", ["config", "--get", "remote.origin.url"], { cwd: root, encoding: "utf8", timeout: 5000 });
            const { host, owner, name } = parseGitHubRemote(remote);
            url = `https://${host}/${owner}/${name}`;
        } catch {
            // No origin, or not a GitHub-style remote: show the name without a link.
        }
        repoUrls.set(root, url);
    }
    return repoUrls.get(root);
}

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
        if (n.kind !== "extension" || !isCopilotComponent(n)) continue;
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
    touchInstruction(id, caller, extra, true);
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
    const id = "agent:unattributed";
    rememberExtra(id, "agent", "Unattributed subagent", { description: "A subagent event was observed without a matching start event." });
    return id;
}

function rememberExtra(id, kind, name, info = {}) {
    if (!usage.extraNodes[id]) {
        usage.extraNodes[id] = { id, kind, name, label: info.label || name, source: info.source || "runtime", plugin: info.plugin, description: info.description || "" };
    }
}

function markTurn(turn, id, caller) {
    turn.add(id);
    if (caller && caller !== id) {
        turn.add(caller);
        turn.add(`${caller}|${id}`);
    }
}

function touch(id, caller, extra, contextOnly = false) {
    if (!id || !usage) return;
    if (extra) rememberExtra(id, ...extra);
    markTurn(turnActive, id, caller);
    if (!contextOnly) markTurn(turnUsage, id, caller);
    if (replaying) return;
    const now = new Date().toISOString();
    const u = (usage.nodes[id] ||= { count: 0, first: now, last: now });
    u.count += 1;
    if (id.startsWith("instruction:")) u.observed = (u.observed || 0) + 1;
    u.last = now;
    if (caller && caller !== id) {
        const e = (usage.edges[`${caller}|${id}`] ||= { count: 0, last: now });
        e.count += 1;
        if (id.startsWith("instruction:")) e.observed = (e.observed || 0) + 1;
        e.last = now;
    }
    scheduleSave();
    broadcastAll();
}

function onEvent(event) {
    if (!usage) return;
    if (fusion.observe(event, replaying)) broadcastAll();
    const d = event.data || {};
    switch (event.type) {
        case "session.model_change":
        case "session.auto_mode_resolved":
            if (!replaying && !event.agentId) void refreshFusionSelection();
            break;
        case "user.message":
            if (event.agentId) break;
            rootProcessing = true;
            turnActive.clear();
            turnUsage.clear();
            turnActive.add(SESSION_NODE);
            instrTurn.clear();
            matchingInstructions.clear();
            for (const ext of openCanvasExtensions(d.transformedContent || d.content)) touchExtension(ext, SESSION_NODE);
            broadcastAll();
            break;
        case "assistant.turn_start":
            if (event.agentId) break;
            rootProcessing = true;
            turnActive.add(SESSION_NODE);
            broadcastAll();
            break;
        case "assistant.message":
            if (!event.agentId && ["final", "final_answer"].includes(d.phase)) {
                rootProcessing = false;
                broadcastAll();
            }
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
        // Idle events aren't persisted, so turn_end is the only end marker a replay can see.
        // The next round's turn_start or tool call sets this again within the same turn.
        case "assistant.turn_end":
        case "assistant.idle":
        case "session.idle":
            if (event.agentId) break;
            rootProcessing = false;
            broadcastAll();
            break;
        case "abort":
        case "session.shutdown":
            if (event.agentId) break;
            rootProcessing = false;
            runningAgents.clear();
            runningParents.clear();
            taskTargets.clear();
            taskCallers.clear();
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
            if (!event.agentId) {
                rootProcessing = true;
                turnActive.add(SESSION_NODE);
            }
            if (d.model) model = d.model;
            const caller = callerOf(event);
            for (const p of readPaths(d.toolName, d.arguments || {})) for (const id of instr.readBy(p)) touchInstruction(id, caller);
            for (const p of editedPaths(d.toolName, d.arguments || {})) {
                for (const id of instr.appliesTo(p)) {
                    if (matchingInstructions.has(id)) continue;
                    matchingInstructions.add(id);
                    broadcastAll();
                }
            }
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
                    taskCallers.set(d.toolCallId, caller);
                    touch(id, caller, ["agent", args.agent_type, { source: "runtime" }]);
                }
            }
            break;
        }
        case "skill.invoked": {
            const src = { project: "repo", inherited: "repo", "personal-copilot": "user", "personal-agents": "user", "personal-claude": "user", plugin: "plugin", builtin: "builtin" }[d.source] || "runtime";
            touch(nodeId("skill", d.name), callerOf(event), ["skill", d.name, { source: src, plugin: d.pluginName, description: d.description }]);
            break;
        }
        case "subagent.started": {
            const guess = agentNodeFor(d.agentType || d.agentName);
            let id = taskTargets.get(d.toolCallId);
            let taskKey = d.toolCallId;
            let counted = !!id;
            if (!id && guess) {
                // The task call may carry a different id than the sub-agent; match by target.
                const candidates = [...taskTargets.entries()].filter(([, v]) => v === guess);
                const pending = candidates.length === 1 ? candidates[0] : null;
                if (pending) {
                    taskKey = pending[0];
                    counted = true;
                }
                id = guess;
            }
            if (!id) break;
            const parent = taskCallers.get(taskKey);
            taskTargets.delete(taskKey);
            taskCallers.delete(taskKey);
            runningAgents.set(d.toolCallId, id);
            if (parent) runningParents.set(d.toolCallId, parent);
            if (event.agentId) agentIdToNode.set(event.agentId, id);
            if (!counted) touch(id, parent, ["agent", d.agentType || d.agentName || d.agentDisplayName, { source: "runtime" }]);
            else broadcastAll();
            break;
        }
        case "subagent.completed":
        case "subagent.failed":
            runningAgents.delete(d.toolCallId);
            runningParents.delete(d.toolCallId);
            taskTargets.delete(d.toolCallId);
            taskCallers.delete(d.toolCallId);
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
    const extensionIds = scan.nodes.filter((n) => n.kind === "extension" && isCopilotComponent(n)).map((n) => n.id);
    migrateExtensionUsage(history, extensionIds);
    if (isOwn && usage) migrateExtensionUsage(usage, extensionIds);
    const current = currentHarness(scan.nodes, history, isOwn && usage ? usage.extraNodes : {});
    scan.nodes = current.nodes;
    let architecture = null, architectureError = null;
    try {
        architecture = architectureDocument(scan.repo.root);
    } catch (error) {
        architectureError = error.message;
    }
    return {
        ...scan,
        repoUrl: repoWebUrl(scan.repo.root),
        architecture,
        architectureError,
        sessionId,
        fusionRevision: fusion.revision,
        live: isOwn
            ? {
                  tracking: true,
                  model,
                  selectedAgent,
                  running: [...new Set([...(rootProcessing || runningAgents.size ? [SESSION_NODE] : []), ...runningAgents.values()])],
                  runningEdges: [...runningAgents].flatMap(([key, id]) => runningParents.has(key) ? [`${runningParents.get(key)}|${id}`] : []),
                  turn: [...turnActive],
                  turnUsage: [...turnUsage],
                  inContext: [...inForce],
                  matchingInstructions: [...matchingInstructions],
                  nodes: usage?.nodes || {},
                  edges: usage?.edges || {},
              }
            : { tracking: false, running: [], turn: [], turnUsage: [], nodes: {}, edges: {} },
        history: current.history,
    };
}

// ---- per-instance loopback servers with SSE --------------------------------------

const servers = new Map(); // instanceId -> { server, url, repoPath, clients:Set }
const architectureServers = new Map();

function relativeInside(root, path) {
    const rel = relative(root, path);
    return rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel : null;
}

function editorPathFor(repo, node) {
    if (repo.root !== ownRepo.root || !node?.path || !/\.md$/i.test(node.path)) return null;
    return relativeInside(ownRepo.root, node.path)?.split(sep).join("/") ?? null;
}

async function openEditor(node, path) {
    const canonicalFile = realpathSync(node.path);
    if (!relativeInside(realpathSync(ownRepo.root), canonicalFile) || !statSync(canonicalFile).isFile()) {
        return false;
    }
    const instanceId = `hm-file-${createHash("sha256").update(node.path).digest("hex").slice(0, 16)}`;
    await session.rpc.canvas.open({
        canvasId: "editor",
        instanceId,
        input: { scope: "repo", path, createIfMissing: false, title: node.label },
    });
    return true;
}

function send(res, state) {
    res.write(`data: ${JSON.stringify(state)}\n\n`);
}

let broadcastTimer = null;
function broadcastAll() {
    if (replaying) return;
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
    const workflowServices = new Map();
    function workflowContext(root) {
        if (!workflowServices.has(root)) workflowServices.set(root, { service: createWorkflowService(root) });
        return workflowServices.get(root);
    }
    const cloudServices = new Map();
    const server = createServer((req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        if (["/events", "/state"].includes(url.pathname) && req.headers.host !== `127.0.0.1:${req.socket.localPort}`) {
            res.writeHead(403);
            res.end();
            return;
        }
        if (["/workflows", "/workflow-prs"].includes(url.pathname) && req.method === "GET") {
            if (req.headers.host !== `127.0.0.1:${req.socket.localPort}`) {
                res.writeHead(403);
                res.end();
                return;
            }
            res.setHeader("Content-Type", "application/json");
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("X-Content-Type-Options", "nosniff");
            const { root } = resolveRepo(entry.repoPath || sessionCwd);
            const context = workflowContext(root);
            const refresh = url.searchParams.get("refresh") === "1";
            const definitions = url.pathname === "/workflows";
            const result = definitions ? context.service.workflows(refresh) : context.service.mergedPRs(refresh);
            result.then((data) => {
                if (definitions) {
                    context.snapshot = data;
                    res.end(JSON.stringify({ ...data, root, canOpenInEditor: root === ownRepo.root }));
                } else {
                    const { counts, scanned, total, complete, fetchedAt, stale } = data;
                    res.end(JSON.stringify({ counts, scanned, total, complete, fetchedAt, stale }));
                }
            }).catch((error) => {
                res.statusCode = 502;
                res.end(JSON.stringify({ error: error.message }));
            });
            return;
        }
        if (url.pathname === "/cloud-agent" && req.method === "GET") {
            if (req.headers.host !== `127.0.0.1:${req.socket.localPort}`) {
                res.writeHead(403);
                res.end();
                return;
            }
            res.setHeader("Content-Type", "application/json");
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("X-Content-Type-Options", "nosniff");
            const { root } = resolveRepo(entry.repoPath || sessionCwd);
            if (!cloudServices.has(root)) cloudServices.set(root, createCloudAgentService(root));
            cloudServices.get(root).snapshot(url.searchParams.get("refresh") === "1")
                .then((data) => res.end(JSON.stringify({ ...data, root })))
                .catch((error) => {
                    res.statusCode = 502;
                    res.end(JSON.stringify({ error: error.message }));
                });
            return;
        }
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
        if (url.pathname === "/fusion" && req.method === "GET") {
            if (req.headers.host !== `127.0.0.1:${req.socket.localPort}`) {
                res.writeHead(403);
                res.end("Fusion history is available only on this canvas's loopback address.");
                return;
            }
            res.writeHead(200, {
                "Content-Type": "application/json",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            });
            res.end(JSON.stringify(fusion.snapshot()));
            return;
        }
        if (url.pathname === "/file-date" && req.method === "GET") {
            if (req.headers.host !== `127.0.0.1:${req.socket.localPort}`) {
                res.writeHead(403);
                res.end();
                return;
            }
            try {
                const id = url.searchParams.get("id");
                const { repo, nodes } = scanFor(entry.repoPath);
                const node = nodes.find((item) => item.id === id);
                const stat = node?.path ? statSync(node.path) : null;
                const file = stat?.isFile();
                res.writeHead(file ? 200 : 204, {
                    "Content-Type": "application/json",
                    "Cache-Control": "no-store",
                });
                res.end(file ? JSON.stringify({ modifiedAt: stat.mtime.toISOString(), canOpenInEditor: !!editorPathFor(repo, node) }) : undefined);
            } catch (error) {
                res.writeHead(error.code === "ENOENT" ? 404 : 500);
                res.end("File modification date could not be read.");
            }
            return;
        }
        if (url.pathname === "/open-file" && req.method === "POST") {
            const host = `127.0.0.1:${req.socket.localPort}`;
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            if (req.headers.host !== host || req.headers.origin !== `http://${host}`) {
                res.writeHead(403);
                res.end("Open files from the Harness Map canvas.");
                return;
            }
            const openingWorkflow = url.searchParams.has("workflow");
            let repo, node;
            if (openingWorkflow) {
                repo = resolveRepo(entry.repoPath || sessionCwd);
                const snapshot = workflowServices.get(repo.root)?.snapshot;
                if (repo.root !== url.searchParams.get("root") || !snapshot) {
                    res.writeHead(409);
                    res.end("The workflow list is out of date. Refresh it and try again.");
                    return;
                }
                if (repo.root !== ownRepo.root) {
                    res.writeHead(403);
                    res.end("Editor can only open files from the current checkout. Use the GitHub link instead.");
                    return;
                }
                const definition = workflowDefinition(snapshot, url.searchParams.get("workflow"));
                if (!definition) {
                    res.writeHead(404);
                    res.end("That workflow is no longer in the list. Refresh it and try again.");
                    return;
                }
                node = { path: join(repo.root, definition.path), label: definition.name };
            } else {
                const scan = scanFor(entry.repoPath);
                repo = scan.repo;
                node = scan.nodes.find((item) => item.id === url.searchParams.get("id"));
            }
            const path = editorPathFor(repo, node);
            if (!path) {
                res.writeHead(404);
                res.end("No Markdown file in this checkout can be opened for that component.");
                return;
            }
            openEditor(node, path).then((opened) => {
                res.writeHead(opened ? 204 : 403);
                res.end(opened ? undefined : "Only files inside this checkout can be opened.");
            }).catch((error) => {
                if (openingWorkflow && error.code === "ENOENT") {
                    res.writeHead(404);
                    res.end("This workflow file is not in the current checkout. Use its GitHub link to view the default-branch version.");
                } else {
                    res.writeHead(error.code === "ENOENT" ? 404 : 500);
                    res.end(`Could not open the file in Editor: ${error.message}`);
                }
            });
            return;
        }
        if (url.pathname === "/open-architecture" && req.method === "POST") {
            const host = `127.0.0.1:${req.socket.localPort}`;
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            if (req.headers.host !== host || req.headers.origin !== `http://${host}`) {
                res.writeHead(403);
                res.end("Open architecture from the Harness Map canvas.");
                return;
            }
            const repo = resolveRepo(entry.repoPath || sessionCwd);
            if (url.searchParams.get("root") !== repo.root) {
                res.writeHead(409);
                res.end("The repository changed. Refresh Harness Map and try again.");
                return;
            }
            const instanceId = `hm-architecture-${createHash("sha256").update(repo.root).digest("hex").slice(0, 16)}`;
            entry.session.rpc.canvas.open({
                extensionId: entry.extensionId,
                canvasId: "repo-architecture",
                instanceId,
                input: { repoPath: repo.root },
            }).then(() => {
                res.writeHead(204);
                res.end();
            }).catch((error) => {
                res.writeHead(500);
                res.end(`Could not open repository architecture: ${error.message}`);
            });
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
    for (const n of state.nodes) if (!n.runtimeOnly) (byKind[n.kind] ||= []).push(`${n.label} [${n.source}${n.plugin ? `:${n.plugin}` : ""}]`);
    return {
        repo: state.repo,
        architecture: state.architecture,
        architectureError: state.architectureError,
        tracking: state.live.tracking,
        counts: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, v.length])),
        nodes: byKind,
        runtimeOnlyThisSession: state.nodes.filter((n) => n.runtimeOnly).map((n) => `${n.label} [${n.kind}]`),
        staticEdges: state.edges.map((e) => `${e.from} -> ${e.to} (${e.why})`),
        runningNow: state.live.running.map(label),
        usedThisTurn: state.live.turn.filter((x) => !x.includes("|")).map(label),
        usedThisSession: Object.fromEntries(Object.entries(state.live.nodes)
            .map(([id, u]) => [id, id.startsWith("instruction:") ? u.observed : u.count])
            .filter(([, count]) => count > 0)),
        sessionEdges: Object.entries(state.live.edges)
            .filter(([edge, u]) => !edge.split("|")[1]?.startsWith("instruction:") || u.observed)
            .map(([edge]) => edge),
        instructionsInPrompt: (state.live.inContext || []).map(label),
        unconfirmedInstructionMatches: (state.live.matchingInstructions || []).map(label),
        earlierSessions: state.history.sessions,
        usedEarlier: Object.fromEntries(Object.entries(state.history.nodes).map(([id, u]) => [
            id, { count: u.count, last: u.last, ...(id.startsWith("instruction:") ? { mayIncludeLegacyPathMatches: true } : {}) },
        ])),
    };
}

const session = await joinSession({
    canvases: {
        definitions: [
            createCanvas({
                id: "harness-map",
                displayName: "Harness Map",
                description: "Map a repo's agent harnesses, follow Copilot usage and Fusion routes, check the cloud agent harness, and view Agentic Workflows.",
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
                            repoUrls.clear();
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
                        entry = { repoPath, clients: new Set(), session: ctx.session, extensionId: ctx.extensionId };
                        await startServer(entry);
                        servers.set(ctx.instanceId, entry);
                    } else if (entry.repoPath !== repoPath) {
                        entry.repoPath = repoPath;
                        broadcastAll();
                    }
                    entry.session = ctx.session;
                    entry.extensionId = ctx.extensionId;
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
            createCanvas({
                id: "repo-architecture",
                displayName: "Repository architecture",
                description: "Read a repository's human-focused HTML architecture guide.",
                inputSchema: {
                    type: "object",
                    properties: {
                        repoPath: { type: "string", description: "Local repository to read. Defaults to the session's repository." },
                    },
                    additionalProperties: false,
                },
                open: async (ctx) => {
                    const repo = resolveRepo(ctx.input?.repoPath || sessionCwd);
                    if (!architectureDocument(repo.root)) {
                        throw new CanvasError("architecture_not_found", "This repository has no .github/architecture/index.html.");
                    }
                    let entry = architectureServers.get(ctx.instanceId);
                    if (entry && entry.root !== repo.root) {
                        architectureServers.delete(ctx.instanceId);
                        await entry.close();
                        entry = null;
                    }
                    if (!entry) {
                        entry = await startArchitectureServer(repo.root);
                        architectureServers.set(ctx.instanceId, entry);
                    }
                    return { title: `Architecture: ${repo.name}`, url: entry.url };
                },
                onClose: async (ctx) => {
                    const entry = architectureServers.get(ctx.instanceId);
                    if (!entry) return;
                    architectureServers.delete(ctx.instanceId);
                    await entry.close();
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
// Restore ephemeral turn attribution without counting historical events again.
replaying = true;
try {
    for (const event of priorEvents(sessionId, [
        "user.message", "assistant.turn_start", "assistant.turn_end", "assistant.message", "assistant.idle", "session.idle", "abort", "session.shutdown",
        "system.message", "system.notification", "tool.execution_start", "skill.invoked",
        "subagent.started", "subagent.completed", "subagent.failed", "subagent.selected", "subagent.deselected",
        ...FUSION_EVENTS,
    ])) onEvent(event);
} finally {
    replaying = false;
}
// A reload mid-turn only replays the current route, so resume it as running.
if (rootProcessing) fusion.resumeLatest();
// Keep this extension eager: its session.on observer must run before canvas activation.
session.on(onEvent);
void refreshFusionSelection();
