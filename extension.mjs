// Extension: harness-map
// Canvas that maps a repository's Copilot harness (agents, skills, MCP servers,
// instructions, hooks, extensions) and highlights what this session is using.

import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, dirname, isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { joinSession, createCanvas, CanvasError } from "@microsoft/copilot-sdk/extension";
import { resolveRepo } from "./scan.mjs";
import { createTracker, toolCallEvent } from "./tracker.mjs";
import { createCallLog } from "./usage.mjs";
import { createWorkflowService, workflowDefinition } from "./workflows.mjs";
import { createCloudAgentService } from "./cloud.mjs";
import { architectureDocument, startArchitectureServer } from "./architecture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
let session;
const tracker = createTracker({
    cwd: process.cwd(),
    onChange: () => broadcastAll(),
    currentModel: () => session.rpc.model.getCurrent(),
});
const { sessionCwd, ownRepo, fusion, buildState, scanFor } = tracker;

// Fusion passes can be rolled back before their tool events reach the session log,
// but the pre-tool hook still sees each call. It only observes: never blocks or changes a call.
let callLog = null;
const pendingCalls = [];
function onPreToolUse(input, invocation) {
    try {
        // Subagent calls carry their own runtime session id; their events already name the agent.
        if (input?.sessionId && invocation?.sessionId && input.sessionId !== invocation.sessionId) return;
        const event = toolCallEvent(input);
        if (!event) return;
        if (!callLog) {
            if (pendingCalls.length < 200) pendingCalls.push(event);
            return;
        }
        tracker.onEvent(event);
        void callLog.append(event);
    } catch {
        // Observation only.
    }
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

session = await joinSession({
    hooks: { onPreToolUse },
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
                            tracker.refresh();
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

tracker.start(session.sessionId);
tracker.restore();
// Keep this extension eager: its session.on observer must run before canvas activation.
session.on(tracker.onEvent);
callLog = createCallLog(session.sessionId);
for (const event of pendingCalls.splice(0)) {
    tracker.onEvent(event);
    void callLog.append(event);
}
void tracker.refreshFusionSelection();
