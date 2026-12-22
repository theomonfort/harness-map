// Harness Map host for the VS Code panel. VS Code agent sessions run on the same
// Copilot runtime as the app and write the same events.jsonl, so this follows the
// newest session for the folder and replays its events through the canvas tracker.

import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { COPILOT_HOME } from "../scan.mjs";
import { createTracker, TOOL_CALL_EVENT } from "../tracker.mjs";
import { CALLS_DIR } from "../usage.mjs";
import { createWorkflowService, workflowDefinition } from "../workflows.mjs";
import { createCloudAgentService } from "../cloud.mjs";
import { ARCHITECTURE_PATH, architectureDocument } from "../architecture.mjs";

const SESSION_STATE = join(COPILOT_HOME, "session-state");
const RECENT_MS = 14 * 24 * 60 * 60 * 1000;
const VSCODE_CLIENT = "vscode-agent-host";

function inside(root, path) {
    const rel = relative(root, path);
    return rel === "" || (!!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function canonical(path) {
    try {
        return realpathSync(path);
    } catch {
        return null;
    }
}

export function parseWorkspace(text) {
    const out = {};
    for (const line of String(text).split(/\r?\n/)) {
        const match = line.match(/^([a-z_]+):\s?(.*)$/);
        if (match) out[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, "$2");
    }
    return out;
}

// Sessions for this repository, VS Code sessions first, then newest activity.
export function createSessionFinder(root, { dir = SESSION_STATE, now = Date.now } = {}) {
    const repoRoot = realpathSync(root);
    const known = new Map(); // id -> session metadata, or null when it belongs elsewhere
    return function findSessions() {
        let ids;
        try {
            ids = readdirSync(dir);
        } catch {
            return [];
        }
        const sessions = [];
        for (const id of ids) {
            if (known.get(id) === null) continue;
            let meta = known.get(id);
            if (!meta) {
                let workspace;
                try {
                    workspace = parseWorkspace(readFileSync(join(dir, id, "workspace.yaml"), "utf8"));
                } catch {
                    continue; // Not written yet; check again on the next pass.
                }
                const gitRoot = workspace.git_root && canonical(workspace.git_root);
                const cwd = workspace.cwd && canonical(workspace.cwd);
                const ours = gitRoot ? gitRoot === repoRoot : !!cwd && inside(repoRoot, cwd);
                meta = ours ? { id, name: workspace.name || "", client: workspace.last_client_name || workspace.client_name || "" } : null;
                known.set(id, meta);
                if (!meta) continue;
            }
            let modified;
            try {
                modified = statSync(join(dir, id, "events.jsonl")).mtimeMs;
            } catch {
                continue;
            }
            if (now() - modified > RECENT_MS) continue;
            sessions.push({ ...meta, modified });
        }
        return sessions.sort((a, b) => Number(b.client === VSCODE_CLIENT) - Number(a.client === VSCODE_CLIENT) || b.modified - a.modified);
    };
}

// Reads complete JSON lines appended since the last poll.
export function createEventTail(file) {
    let offset = 0, rest = "", decoder = new StringDecoder("utf8");
    return function readNew() {
        let fd;
        try {
            fd = openSync(file, "r");
        } catch {
            return [];
        }
        try {
            const size = fstatSync(fd).size;
            if (size < offset) {
                offset = 0;
                rest = "";
                decoder = new StringDecoder("utf8");
            }
            if (size === offset) return [];
            const buffer = Buffer.alloc(size - offset);
            const read = readSync(fd, buffer, 0, buffer.length, offset);
            offset += read;
            const lines = (rest + decoder.write(buffer.subarray(0, read))).split("\n");
            rest = lines.pop();
            const events = [];
            for (const line of lines) {
                if (!line.trim()) continue;
                try {
                    const event = JSON.parse(line);
                    if (event && typeof event === "object") events.push(event);
                } catch {
                    // A malformed line should not hide later events.
                }
            }
            return events;
        } finally {
            closeSync(fd);
        }
    };
}

export function createHarnessHost(folder, {
    post,
    findSessions,
    sessionDir = SESSION_STATE,
    callsDir = CALLS_DIR,
    eventPollMs = 500,
    sessionPollMs = 2000,
} = {}) {
    const root = realpathSync(folder);
    const find = findSessions || createSessionFinder(root, { dir: sessionDir });
    const workflows = createWorkflowService(root);
    const cloud = createCloudAgentService(root);
    let tracker, session = null, readEvents = null, readCalls = null, workflowSnapshot, stateTimer, disposed = false;

    // Session log events, then hook records from the extension (calls rolled back by Fusion).
    function readNew() {
        if (!readEvents) return [];
        return [...readEvents(), ...readCalls().filter((event) => event.type === TOOL_CALL_EVENT)];
    }

    function publish() {
        if (disposed) return;
        let state;
        try {
            state = tracker.buildState();
        } catch (error) {
            post({ type: "failure", error: error.message });
            return;
        }
        if (!session) state.live = { tracking: false, running: [], turn: [], turnUsage: [], nodes: {}, edges: {} };
        state.host = { name: "vscode", session: session && { id: session.id, label: session.name || session.id.slice(0, 8) } };
        post({ type: "state", state });
    }

    function schedulePublish() {
        if (stateTimer) return;
        stateTimer = setTimeout(() => {
            stateTimer = null;
            publish();
        }, 120);
    }

    function follow(next) {
        session = next || null;
        tracker = createTracker({ cwd: root, persist: false, countReplay: true, onChange: schedulePublish, scanOptions: { requireRepoRoot: true } });
        tracker.start(session?.id);
        readEvents = session ? createEventTail(join(sessionDir, session.id, "events.jsonl")) : null;
        readCalls = session ? createEventTail(join(callsDir, `${session.id}.jsonl`)) : null;
        if (readEvents) {
            tracker.replay(readNew());
            // Idle events are not persisted, so an open turn in the log is still running.
            if (tracker.processing) tracker.fusion.resumeLatest();
        }
        publish();
    }

    function checkSessions() {
        const best = find()[0];
        if (best?.id !== session?.id) follow(best);
    }

    follow(find()[0]);
    const eventTimer = setInterval(() => {
        if (!readEvents) return;
        for (const event of readNew()) tracker.onEvent(event);
    }, eventPollMs);
    const sessionTimer = setInterval(checkSessions, sessionPollMs);

    const json = (status, value) => ({ status, body: JSON.stringify(value), contentType: "application/json" });
    const text = (status, body) => ({ status, body, contentType: "text/plain; charset=utf-8" });

    function scannedFile(id) {
        const node = tracker.scanFor().nodes.find((item) => item.id === id);
        if (!node?.path) return null;
        try {
            const path = realpathSync(node.path);
            const stat = statSync(path);
            return stat.isFile() ? { path, stat, label: node.label } : null;
        } catch {
            return null;
        }
    }

    async function request(path, method = "GET") {
        const url = new URL(path, "http://harness-map.invalid/");
        const refresh = url.searchParams.get("refresh") === "1";
        try {
            switch (`${method} ${url.pathname}`) {
                case "GET /fusion":
                    return json(200, tracker.fusion.snapshot());
                case "GET /workflows":
                    workflowSnapshot = await workflows.workflows(refresh);
                    return json(200, { ...workflowSnapshot, root: tracker.ownRepo.root, canOpenInEditor: true });
                case "GET /workflow-prs": {
                    const { counts, scanned, total, complete, fetchedAt, stale } = await workflows.mergedPRs(refresh);
                    return json(200, { counts, scanned, total, complete, fetchedAt, stale });
                }
                case "GET /cloud-agent":
                    return json(200, { ...(await cloud.snapshot(refresh)), root: tracker.ownRepo.root });
                case "GET /file-date": {
                    const file = scannedFile(url.searchParams.get("id"));
                    return file ? json(200, { modifiedAt: file.stat.mtime.toISOString(), canOpenInEditor: true }) : { status: 204 };
                }
                case "POST /open-file": {
                    if (url.searchParams.has("workflow")) {
                        if (url.searchParams.get("root") !== tracker.ownRepo.root || !workflowSnapshot) return text(409, "The workflow list is out of date. Refresh it and try again.");
                        const definition = workflowDefinition(workflowSnapshot, url.searchParams.get("workflow"));
                        if (!definition) return text(404, "That workflow is no longer in the list. Refresh it and try again.");
                        const file = canonical(join(root, definition.path));
                        if (!file || !inside(root, file)) return text(404, "This workflow file is not in the current checkout. Use its GitHub link to view the default-branch version.");
                        return { status: 204, open: file };
                    }
                    const file = scannedFile(url.searchParams.get("id"));
                    return file ? { status: 204, open: file.path } : text(404, "That component no longer has a file. Refresh and try again.");
                }
                case "POST /open-architecture":
                    if (url.searchParams.get("root") !== tracker.ownRepo.root) return text(409, "The repository changed. Refresh Harness Map and try again.");
                    if (!architectureDocument(root)) return text(404, "This repository has no architecture guide.");
                    return { status: 204, architecture: join(root, ARCHITECTURE_PATH) };
                case "POST /refresh":
                    tracker.refresh();
                    checkSessions();
                    publish();
                    return { status: 204 };
                default:
                    return text(404, "Not found.");
            }
        } catch (error) {
            return url.pathname === "/open-architecture" || url.pathname === "/open-file"
                ? text(500, error.message)
                : json(502, { error: error.message });
        }
    }

    return {
        root,
        get session() { return session; },
        publish,
        request,
        dispose() {
            disposed = true;
            clearInterval(eventTimer);
            clearInterval(sessionTimer);
            clearTimeout(stateTimer);
        },
    };
}

const THEME = `:root {
  --background-color-default: var(--vscode-editor-background);
  --text-color-default: var(--vscode-editor-foreground);
  --text-color-muted: var(--vscode-descriptionForeground);
  --border-color-default: var(--vscode-panel-border, var(--vscode-widget-border));
  --text-color-danger: var(--vscode-errorForeground);
  --color-focus-outline: var(--vscode-focusBorder);
  --font-sans: var(--vscode-font-family);
  --font-mono: var(--vscode-editor-font-family);
}`;

export function webviewHtml(html, nonce) {
    const policy = `default-src 'none'; script-src 'nonce-${nonce}'; style-src-elem 'nonce-${nonce}'; style-src-attr 'unsafe-inline'; base-uri 'none'; form-action 'none'`;
    return html
        .replace("<head>", `<head>\n<meta http-equiv="Content-Security-Policy" content="${policy}">`)
        .replace("<style>", `<style nonce="${nonce}">`)
        .replace("</style>", `</style>\n<style nonce="${nonce}">\n${THEME}\n</style>`)
        .replace("<script>", `<script nonce="${nonce}">`);
}

// Repository HTML is a document for people: no scripts, no network.
export function architectureHtml(path) {
    const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
    const html = readFileSync(path, "utf8");
    const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
    return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (head) => `${head}\n${meta}`) : `${meta}\n${html}`;
}
