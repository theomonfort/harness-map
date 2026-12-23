// Session usage tracking shared by the Copilot canvas and the VS Code panel.
// Both hosts feed it the same Copilot SDK session events.

import { execFileSync } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { scanHarness, resolveRepo, nodeId, extensionNodeId, isCopilotComponent, MCP_ALIASES, norm } from "./scan.mjs";
import { currentHarness, emptyUsage, loadHistory, loadSessionUsage, saveSessionUsage } from "./usage.mjs";
import { createInstructionTracker, editedPaths, readPaths, priorEvents } from "./instructions.mjs";
import { createFusionTracker, FUSION_EVENTS } from "./fusion.mjs";
import { parseGitHubRemote } from "./workflows.mjs";
import { architectureDocument } from "./architecture.mjs";

export const SESSION_NODE = "session:session";
export const TOOL_CALL_EVENT = "harness_map.tool_call";

const CANVAS_TOOLS = new Set(["open_canvas", "invoke_canvas_action", "list_canvas_capabilities", "close_canvas"]);
const str = (value) => (typeof value === "string" && value ? value : undefined);

// The non-sensitive part of a tool call's arguments that attribution needs: markdown files it
// reads (instructions), the skill name, the subagent type and canvas ids. Nothing else is kept.
export function callTarget(toolName, args, base = "") {
    const a = args && typeof args === "object" ? args : {};
    const target = {};
    const paths = readPaths(toolName, a)
        .map((p) => (isAbsolute(p) || !base ? p : join(base, p)))
        .filter((p) => /\.md$/i.test(p));
    if (paths.length) target.paths = paths;
    if (toolName === "skill" && str(a.skill)) target.skill = a.skill;
    if (toolName === "task" && str(a.agent_type)) target.agentType = a.agent_type;
    if (CANVAS_TOOLS.has(toolName)) for (const key of ["extensionId", "canvasId", "instanceId"]) if (str(a[key])) target[key] = a[key];
    return target;
}

// Compact record of an onPreToolUse hook call. The runtime passes the call's toolCallId (the same
// id as its tool.execution_start) and, for a subagent's call, its agentId and agentType.
export function toolCallEvent(input, sessionId) {
    const toolName = str(input?.toolName);
    if (!toolName) return null;
    const session = str(sessionId) || str(input.sessionId);
    const agentId = str(input.agentId) || (str(input.sessionId) && input.sessionId !== session ? input.sessionId : undefined);
    const time = input.timestamp instanceof Date ? input.timestamp : new Date(input.timestamp || Date.now());
    const data = { toolCallId: str(input.toolCallId), toolName, ...callTarget(toolName, input.toolArgs, str(input.workingDirectory)) };
    if (agentId && str(input.agentType)) data.callerType = input.agentType;
    return {
        type: TOOL_CALL_EVENT,
        timestamp: Number.isNaN(time.getTime()) ? new Date().toISOString() : time.toISOString(),
        sessionId: session,
        ...(agentId ? { agentId } : {}),
        data,
    };
}

export const REPLAY_EVENTS = [
    "user.message", "assistant.turn_start", "assistant.turn_end", "assistant.message", "assistant.idle", "session.idle", "abort", "session.shutdown",
    "system.message", "system.notification", "tool.execution_start", "tool.execution_complete", "skill.invoked",
    "session.tool_baseline", "session.tool_outcomes_recorded", "external_tool.requested",
    "subagent.started", "subagent.completed", "subagent.failed", "subagent.selected", "subagent.deselected",
    ...FUSION_EVENTS,
];

// persist: save this session's usage (the in-session extension owns that file).
// countReplay: count replayed events, for a host that only sees the event log.
export function createTracker({ cwd, onChange = () => {}, persist = true, countReplay = false, currentModel, scanOptions } = {}) {
    const BUILTIN_AGENT_ALIASES = { "general purpose": "general-purpose", "code review": "code-review" };

    const sessionCwd = cwd || process.cwd();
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
    const attributedToolCalls = new Set(); // toolCallIds already handled by MCP or extension attribution
    const context7Tools = ["context7-resolve-library-id", "context7-query-docs"];
    let context7InBaseline = false;
    const requestedToolNames = new Map(); // toolCallId -> tool name the model requested (may carry the server prefix)
    const baselineTools = new Set(); // normalized tool names offered to the model
    const learnedServers = new Map(); // normalized server prefix -> server name, learned from prefixed tool names
    const handledCalls = new Set(); // toolCallIds whose skill, read, agent or extension use is counted (hook or log, first wins)
    const pendingSkills = new Map(); // "caller|skill" -> skill calls counted this turn before their skill.invoked
    const pendingMcpSkills = new Map(); // "caller|name" -> per MCP skill call, whether its server was counted
    let turnStartedAt = null; // root user.message timestamp, to keep older hook records out of This Turn
    let quietTurn = false;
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
    let eventTime = null;
    const loggedSelection = {};

    function broadcastAll() {
        if (!replaying) onChange();
    }

    async function refreshFusionSelection() {
        if (!currentModel) return;
        const request = ++fusionSelectionRequest;
        let current;
        try {
            current = await currentModel();
        } catch {
            // Older runtimes may not expose a model snapshot.
        }
        if (request === fusionSelectionRequest && fusion.setSelection(current)) broadcastAll();
    }

    // Without a model RPC, follow the selection recorded in the event log.
    function logSelection(event) {
        const d = event.data || {};
        if (event.type === "session.start") loggedSelection.modelId = d.selectedModel;
        if (event.type === "session.model_change") {
            loggedSelection.modelId = d.newModel;
            if (d.autoTierIdCompat) loggedSelection.autoTier = d.autoTierIdCompat;
        }
        if (event.type === "session.auto_mode_resolved" && d.autoTier) loggedSelection.autoTier = d.autoTier;
        const tier = loggedSelection.autoTier;
        const fusionTier = /fusion/i.test(tier || "") ? tier : undefined;
        if (fusion.setSelection({ ...loggedSelection, fusionTier, autoTier: fusionTier ? undefined : tier })) broadcastAll();
    }

    function touchInstruction(id, caller, extra, contextOnly = false) {
        if (!id) return;
        const key = `${caller}|${id}`;
        if (instrTurn.has(key)) {
            if (!contextOnly && !quietTurn && !turnUsage.has(key)) {
                markTurn(turnUsage, id, caller);
                broadcastAll();
            }
            return;
        }
        instrTurn.add(key);
        touch(id, caller, extra, contextOnly);
    }

    // ---- extension usage: canvases opened/driven, open panels, declared tools -----------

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
        if (!scanCache.has(key)) scanCache.set(key, scanHarness(key, scanOptions));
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
        if (!persist || saveTimer) return;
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

    // Skills that MCP servers expose (source "mcp") are named mcp:<server>:<skill>, or mcp1:<hex of a
    // sha256 digest> when the host hashes the identity. Their use belongs on the server card.
    function mcpSkillOrigin(name, data = {}) {
        if (typeof name !== "string" || !name) return null;
        const origin = data.mcpOrigin && typeof data.mcpOrigin === "object" ? data.mcpOrigin : null;
        if (data.source !== "mcp" && !origin && !/^mcp\d*:/i.test(name)) return null;
        return { server: str(origin?.serverName) || /^mcp:([^:]+):/i.exec(name)?.[1] || null };
    }

    function queueMcpSkill(key, counted) {
        const queued = pendingMcpSkills.get(key) || [];
        queued.push(counted);
        pendingMcpSkills.set(key, queued);
    }

    function touchMcp(data, caller) {
        const { mcpConfigServerName, mcpServerName, mcpServerDisplayName, mcpConfigSource } = data;
        const known = (name) => {
            if (!name) return false;
            const id = nodeId("mcp", name);
            return scanFor(sessionCwd).nodes.some((node) => node.id === id && isCopilotComponent(node));
        };
        const server = mcpConfigServerName ||
            (known(mcpServerName) ? mcpServerName : null) ||
            (known(mcpServerDisplayName) ? mcpServerDisplayName : null) ||
            mcpServerName;
        if (!norm(server)) return false;
        const source = { user: "user", workspace: "repo", plugin: "plugin", builtin: "builtin" }[mcpConfigSource] || "runtime";
        const id = nodeId("mcp", server);
        touch(id, caller, ["mcp", server, { source, label: mcpServerDisplayName || server }]);
        return true;
    }

    // Connector tools can run under a bare name (query-docs) while the model saw the prefixed one
    // (context7-query-docs). Resolve the server from the request, a known prefix, or the baseline.
    function serverForTool(toolName, toolCallId) {
        const name = norm(typeof toolName === "string" ? toolName : "");
        const requested = norm(requestedToolNames.get(toolCallId));
        if (!name && !requested) return null;
        const servers = new Map(Object.entries(MCP_ALIASES));
        for (const node of [...scanFor(sessionCwd).nodes, ...Object.values(usage.extraNodes)]) {
            if (node.kind === "mcp" && isCopilotComponent(node)) servers.set(norm(node.name), node.name);
        }
        for (const [key, server] of learnedServers) if (!servers.has(key)) servers.set(key, server);
        const prefixes = [...servers].sort(([a], [b]) => b.length - a.length);
        const byPrefix = (n) => n && prefixes.find(([prefix]) => n.length > prefix.length + 1 && n.startsWith(`${prefix}-`))?.[1];
        const learn = (prefixed, bare) => {
            const prefix = prefixed.slice(0, prefixed.length - bare.length - 1);
            const server = servers.get(prefix) || prefix;
            if (!learnedServers.has(prefix)) learnedServers.set(prefix, server);
            return server;
        };
        if (name && requested && requested !== name && requested.endsWith(`-${name}`)) return learn(requested, name);
        const known = byPrefix(name) || byPrefix(requested);
        if (known) return known;
        // Builtins such as view are offered under their own name, so only unlisted names are matched.
        if (name && baselineTools.size && !baselineTools.has(name)) {
            const owners = [...baselineTools].filter((tool) => tool.length > name.length + 1 && tool.endsWith(`-${name}`));
            if (owners.length === 1) return learn(owners[0], name);
        }
        // A baseline has no server metadata; only recognize exact known connector tool names.
        return context7InBaseline && context7Tools.includes(name) ? "context7" : null;
    }

    // Counts an MCP tool call once per toolCallId, whichever event identifies it first.
    function attributeMcpCall(data, caller, toolName = data.toolName) {
        const id = typeof data.toolCallId === "string" && data.toolCallId ? data.toolCallId : null;
        if (id && attributedToolCalls.has(id)) return true;
        let counted = !!(data.mcpConfigServerName || data.mcpServerName || data.mcpServerDisplayName) && touchMcp(data, caller);
        if (!counted) {
            const server = serverForTool(toolName, id);
            if (server) counted = touchMcp({ mcpConfigServerName: server }, caller);
        }
        if (counted && id) attributedToolCalls.add(id);
        return counted;
    }

    function countMcpOutcomes(calls, caller) {
        for (const call of calls) {
            const { toolName, toolCallId } = call || {};
            if (typeof toolCallId !== "string" || !toolCallId || typeof toolName !== "string") continue;
            attributeMcpCall({ toolCallId }, caller, toolName);
        }
    }

    // Counts what one tool call used. The same call can arrive from the onPreToolUse hook, a live
    // tool.execution_start, the start re-emitted when a Fusion pass commits, or a VS Code client
    // request; the toolCallId they share makes the first one count and the others no-ops.
    function attributeCall(caller, data, target) {
        const callId = str(data.toolCallId);
        const fresh = !callId || !handledCalls.has(callId);
        if (callId) handledCalls.add(callId);
        const name = data.toolName;
        if (fresh) {
            for (const p of target.paths || []) for (const id of instr.readBy(p)) touchInstruction(id, caller);
            const mcpSkill = target.skill && mcpSkillOrigin(target.skill);
            if (mcpSkill) {
                const counted = !!mcpSkill.server && touchMcp({ mcpConfigServerName: mcpSkill.server }, caller);
                if (!quietTurn) queueMcpSkill(`${caller}|${target.skill}`, counted);
            } else if (target.skill) {
                const id = nodeId("skill", target.skill);
                const key = `${caller}|${id}`;
                if (!quietTurn) pendingSkills.set(key, (pendingSkills.get(key) || 0) + 1);
                touch(id, caller, ["skill", target.skill, { source: "runtime" }]);
            }
        }
        if (CANVAS_TOOLS.has(name)) {
            if (fresh) {
                const id = target.extensionId ? extensionNode(target.extensionId) : resolveCanvasOwner(target.canvasId, target.instanceId);
                if (id) touchInstruction(id, caller);
            }
            if (callId) attributedToolCalls.add(callId);
            return;
        }
        const toolOwners = toolOwner.get(name);
        if (toolOwners?.size === 1) {
            if (fresh) touchInstruction(toolOwners.values().next().value, caller);
            if (callId) attributedToolCalls.add(callId);
            return;
        }
        // MCP keeps its own per-call record: a later event may name the server when an earlier one could not.
        if (attributeMcpCall(data, caller, name)) return;
        if (fresh && name === "task" && target.agentType) {
            const id = agentNodeFor(target.agentType);
            if (id) {
                taskTargets.set(callId, id);
                taskCallers.set(callId, caller);
                touch(id, caller, ["agent", target.agentType, { source: "runtime" }]);
            }
        }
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
        if (!quietTurn) {
            markTurn(turnActive, id, caller);
            if (!contextOnly) markTurn(turnUsage, id, caller);
        }
        if (replaying && !countReplay) return;
        const now = (countReplay && eventTime) || new Date().toISOString();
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
        eventTime = typeof event.timestamp === "string" ? event.timestamp : null;
        if (fusion.observe(event, replaying)) broadcastAll();
        const d = event.data || {};
        switch (event.type) {
            case "session.start":
            case "session.model_change":
            case "session.auto_mode_resolved":
                if (event.agentId) break;
                if (!currentModel) logSelection(event);
                else if (!replaying && event.type !== "session.start") void refreshFusionSelection();
                break;
            case "user.message":
                if (event.agentId) break;
                rootProcessing = true;
                turnActive.clear();
                turnUsage.clear();
                turnActive.add(SESSION_NODE);
                instrTurn.clear();
                matchingInstructions.clear();
                pendingSkills.clear();
                pendingMcpSkills.clear();
                if (typeof event.timestamp === "string") turnStartedAt = event.timestamp;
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
                for (const request of Array.isArray(d.toolRequests) ? d.toolRequests : []) {
                    if (typeof request?.toolCallId === "string" && typeof request.name === "string") requestedToolNames.set(request.toolCallId, request.name);
                }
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
                for (const p of editedPaths(d.toolName, d.arguments || {})) {
                    for (const id of instr.appliesTo(p)) {
                        if (matchingInstructions.has(id)) continue;
                        matchingInstructions.add(id);
                        broadcastAll();
                    }
                }
                attributeCall(caller, d, callTarget(d.toolName, d.arguments));
                break;
            }
            case "tool.execution_complete": {
                // VS Code can supply MCP server metadata only on completion.
                attributeMcpCall(d, callerOf(event));
                break;
            }
            // VS Code client-side tools (its file reads, connector tools) are requested outside tool.execution_start.
            case "external_tool.requested": {
                attributeCall(callerOf(event), d, callTarget(d.toolName, d.arguments));
                break;
            }
            case "session.tool_baseline":
                if (Array.isArray(d.tools)) {
                    for (const tool of d.tools) if (typeof tool?.name === "string" && tool.name) baselineTools.add(norm(tool.name));
                    context7InBaseline = context7Tools.every((name) => baselineTools.has(name));
                }
                break;
            case "session.tool_outcomes_recorded": {
                if (Array.isArray(d.toolCalls)) countMcpOutcomes(d.toolCalls, callerOf(event));
                break;
            }
            case "skill.invoked": {
                const mcpSkill = mcpSkillOrigin(d.name, d);
                if (mcpSkill) {
                    const caller = callerOf(event);
                    const queued = pendingMcpSkills.get(`${caller}|${d.name}`);
                    const counted = queued?.length ? queued.shift() : false;
                    if (!counted && mcpSkill.server) touchMcp({ mcpConfigServerName: mcpSkill.server }, caller);
                    break;
                }
                const src = { project: "repo", inherited: "repo", "personal-copilot": "user", "personal-agents": "user", "personal-claude": "user", plugin: "plugin", builtin: "builtin" }[d.source] || "runtime";
                const caller = callerOf(event);
                const id = nodeId("skill", d.name);
                const extra = ["skill", d.name, { source: src, plugin: d.pluginName, description: d.description }];
                // skill.invoked has no toolCallId; it follows its skill call, which already counted it.
                const key = `${caller}|${id}`;
                const pending = pendingSkills.get(key) || 0;
                if (pending) {
                    pendingSkills.set(key, pending - 1);
                    if (usage.extraNodes[id]?.source === "runtime") delete usage.extraNodes[id];
                    rememberExtra(id, ...extra);
                    break;
                }
                touch(id, caller, extra);
                break;
            }
            // Written by this extension's onPreToolUse hook (see toolCallEvent), not by the runtime.
            // It covers Fusion passes that are rolled back before their events reach the session log.
            case TOOL_CALL_EVENT: {
                const caller = event.agentId && !agentIdToNode.has(event.agentId) && agentNodeFor(d.callerType)
                    ? agentNodeFor(d.callerType)
                    : callerOf(event);
                // A record read after a later user message still counts, but not as this turn's activity.
                quietTurn = !!(turnStartedAt && typeof event.timestamp === "string" && event.timestamp < turnStartedAt);
                try {
                    attributeCall(caller, d, d);
                } finally {
                    quietTurn = false;
                }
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


    function refresh() {
        instr.reload();
        scanCache.clear();
        historyCache.clear();
        repoUrls.clear();
        loadExtensionMap();
        broadcastAll();
    }

    function start(id) {
        sessionId = id || "unknown";
        usage = persist ? loadSessionUsage(ownRepo, sessionId) : emptyUsage(ownRepo, sessionId);
        loadExtensionMap();
    }

    function replay(events) {
        replaying = true;
        try {
            for (const event of events) onEvent(event);
        } finally {
            replaying = false;
        }
    }

    return {
        sessionCwd,
        ownRepo,
        get sessionId() { return sessionId; },
        get processing() { return rootProcessing; },
        fusion,
        buildState,
        scanFor,
        onEvent,
        refresh,
        refreshFusionSelection,
        replay,
        start,
        // Canvas extension startup: restore canvas owners and the current turn from the persisted log,
        // then this session's hook records, so calls counted before a reload are not counted again.
        restore(calls = []) {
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
            replay(priorEvents(sessionId, REPLAY_EVENTS));
            replay(calls.filter((event) => event?.type === TOOL_CALL_EVENT));
            // A reload mid-turn only replays the current route, so resume it as running.
            if (rootProcessing) fusion.resumeLatest();
        },
    };
}
