import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createEventTail, createHarnessHost, createSessionFinder, webviewHtml } from "./host.mjs";
import { toolCallEvent } from "../tracker.mjs";

function fixture(t) {
    const temp = realpathSync(mkdtempSync(join(tmpdir(), "harness-map-vscode-")));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const root = join(temp, "repo");
    mkdirSync(root);
    execFileSync("git", ["init", "-q", root]);
    const sessions = join(temp, "session-state");
    const addSession = (id, gitRoot, client, events = []) => {
        mkdirSync(join(sessions, id), { recursive: true });
        writeFileSync(join(sessions, id, "workspace.yaml"), `id: ${id}\ncwd: ${gitRoot}\ngit_root: ${gitRoot}\nlast_client_name: ${client}\nname: ${id} chat\n`);
        writeFileSync(join(sessions, id, "events.jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + (events.length ? "\n" : ""));
    };
    return { temp, root, sessions, addSession };
}

test("session finder prefers VS Code sessions for the same repository", (t) => {
    const { temp, root, sessions, addSession } = fixture(t);
    addSession("app", root, "github/autopilot");
    addSession("vscode", root, "vscode-agent-host");
    addSession("other", join(temp, "elsewhere"), "vscode-agent-host");
    const found = createSessionFinder(root, { dir: sessions })();
    assert.deepEqual(found.map((session) => session.id), ["vscode", "app"]);
});

test("event tail returns only complete appended lines", (t) => {
    const { temp } = fixture(t);
    const file = join(temp, "events.jsonl");
    writeFileSync(file, '{"type":"a"}\n{"type":');
    const read = createEventTail(file);
    assert.deepEqual(read().map((event) => event.type), ["a"]);
    appendFileSync(file, '"b"}\n');
    assert.deepEqual(read().map((event) => event.type), ["b"]);
    assert.deepEqual(read(), []);
});

test("VS Code host follows a session's subagents from its event log", async (t) => {
    const { root, sessions, addSession } = fixture(t);
    addSession("live", root, "vscode-agent-host", [
        { type: "user.message", data: { content: "hi" } },
        { type: "tool.execution_start", data: { toolName: "task", toolCallId: "call-1", arguments: { agent_type: "explore" } } },
        { type: "subagent.started", data: { toolCallId: "call-1", agentName: "explore" } },
    ]);
    const states = [];
    const host = createHarnessHost(root, { post: (message) => message.type === "state" && states.push(message.state), sessionDir: sessions, eventPollMs: 20, sessionPollMs: 1000 });
    t.after(() => host.dispose());
    let state = states.at(-1);
    assert.equal(state.host.session.id, "live");
    assert.equal(state.live.tracking, true);
    assert.deepEqual(state.live.running.sort(), ["agent:explore", "session:session"]);
    assert.equal(state.live.nodes["agent:explore"].count, 1);
    assert.ok(state.nodes.some((node) => node.id === "session:session"));

    appendFileSync(join(sessions, "live", "events.jsonl"), JSON.stringify({ type: "subagent.completed", data: { toolCallId: "call-1" } }) + "\n");
    for (let i = 0; i < 50 && states.at(-1).live.running.includes("agent:explore"); i++) await sleep(20);
    state = states.at(-1);
    assert.deepEqual(state.live.running, ["session:session"]);
    assert.equal((await host.request("fusion")).status, 200);
});

test("VS Code host attributes completed MCP calls and native instruction reads", async (t) => {
    const { root, sessions, addSession } = fixture(t);
    const instruction = ".github/instructions/frontend rules.instructions.md";
    mkdirSync(join(root, ".github", "instructions"), { recursive: true });
    writeFileSync(join(root, instruction), "---\napplyTo: '**/*.tsx'\n---\n");
    mkdirSync(join(root, ".vscode"));
    writeFileSync(join(root, ".vscode", "mcp.json"), '{"servers":{"context7":{"url":"https://example.test/mcp"}}}');
    writeFileSync(join(root, ".mcp.json"), '{"mcpServers":{"excalidraw":{"url":"https://example.test/mcp"}}}');

    addSession("live", root, "vscode-agent-host", [
        { type: "user.message", data: { content: "hi" } },
        { type: "tool.execution_start", data: { toolName: "context7-resolve-library-id", toolCallId: "resolve" } },
        { type: "tool.execution_complete", data: { toolCallId: "resolve", success: true, mcpServerName: "Context7" } },
        { type: "tool.execution_start", data: { toolName: "excalidraw-list", toolCallId: "list", mcpConfigServerName: "excalidraw" } },
        { type: "tool.execution_complete", data: { toolCallId: "list", success: true, mcpServerName: "excalidraw" } },
        { type: "tool.execution_start", data: { toolName: "vscode_readFile", toolCallId: "read", arguments: { filePath: pathToFileURL(join(root, instruction)).href } } },
        { type: "subagent.started", agentId: "child", data: { agentName: "explore", toolCallId: "task" } },
        { type: "tool.execution_start", agentId: "child", data: { toolName: "context7-query-docs", toolCallId: "query" } },
    ]);
    let state;
    const host = createHarnessHost(root, {
        post: (message) => { if (message.type === "state") state = message.state; },
        sessionDir: sessions, eventPollMs: 20,
    });
    t.after(() => host.dispose());

    const instructionId = state.nodes.find((node) => node.path === join(root, instruction)).id;
    assert.equal(state.live.nodes[instructionId]?.observed, 1);
    // The subagent's prefixed call is attributed at start; its later completion must not double count.
    assert.equal(state.live.nodes["mcp:context7"]?.count, 2);
    assert.equal(state.live.nodes["mcp:excalidraw"]?.count, 1);

    const events = [
        { type: "tool.execution_complete", agentId: "child", data: { toolCallId: "query", success: true, mcpServerName: "vscode-runtime-id", mcpServerDisplayName: "context7" } },
        { type: "user.message", data: { content: "next turn" } },
        { type: "tool.execution_start", data: { toolName: "readFile", toolCallId: "read-again", arguments: { filePath: instruction } } },
    ];
    appendFileSync(join(sessions, "live", "events.jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    for (let i = 0; i < 50 && state.live.nodes[instructionId]?.observed !== 2; i++) await sleep(20);
    assert.equal(state.live.nodes[instructionId]?.observed, 2);
    assert.equal(state.live.nodes["mcp:context7"]?.count, 2);
    assert.equal(state.live.edges["agent:explore|mcp:context7"]?.count, 1);
    assert.equal(state.live.nodes["mcp:vscode-runtime-id"], undefined);
});

test("VS Code host counts MCP calls from durable Fusion outcomes once", async (t) => {
    const { root, sessions, addSession } = fixture(t);
    const instruction = ".github/instructions/frontend.instructions.md";
    mkdirSync(join(root, ".github", "instructions"), { recursive: true });
    writeFileSync(join(root, instruction), "---\napplyTo: '**/*.tsx'\n---\n");
    writeFileSync(join(root, ".mcp.json"), '{"mcpServers":{"docs":{"url":"https://example.test/mcp"},"docs-team":{"url":"https://example.test/mcp"}}}');

    const outcome = (toolCallId, toolName) => ({ toolCallId, toolName, success: true });
    const summary = (...toolCalls) => ({ type: "session.tool_outcomes_recorded", data: { toolCalls, fusion: { fusionId: "fusion-1", phaseId: "phase-1", phaseOutcome: "succeeded" } } });
    addSession("live", root, "vscode-agent-host", [
        { type: "session.tool_baseline", data: { tools: ["context7-resolve-library-id", "context7-query-docs", "unrelated-do-work"].map((name) => ({ name, deferred: false })) } },
        { type: "user.message", data: { content: "hi" } },
        { type: "tool.execution_start", data: { toolName: "search", toolCallId: "duplicate", mcpServerName: "docs-team" } },
        { type: "tool.execution_complete", data: { toolCallId: "duplicate", success: true, mcpServerName: "docs-team" } },
        summary(
            outcome("duplicate", "docs-team-search"),
            outcome("longest", "docs-team-query"),
            outcome("alias", "github-mcp-list_issues"),
            outcome("resolve", "context7-resolve-library-id"),
            outcome("read", "view"),
            outcome("skill", "skill"),
            outcome("unknown", "unrelated-do-work"),
        ),
    ]);
    let state;
    const host = createHarnessHost(root, {
        post: (message) => { if (message.type === "state") state = message.state; },
        sessionDir: sessions, eventPollMs: 20,
    });
    t.after(() => host.dispose());

    const instructionId = state.nodes.find((node) => node.path === join(root, instruction)).id;
    assert.equal(state.live.nodes[instructionId], undefined);
    assert.equal(state.live.nodes["mcp:unrelated"], undefined);
    assert.equal(state.live.nodes["mcp:docs"], undefined);
    assert.equal(state.live.nodes["mcp:docs-team"]?.count, 2);
    assert.equal(state.live.nodes["mcp:github-mcp-server"]?.count, 1);
    assert.equal(state.live.nodes["mcp:context7"]?.count, 1);
    assert.ok(state.nodes.some((node) => node.id === "mcp:context7"));

    const events = [
        summary(outcome("resolve", "context7-resolve-library-id"), outcome("query", "context7-query-docs")),
        { type: "tool.execution_start", data: { toolName: "query-docs", toolCallId: "query", mcpServerName: "context7" } },
    ];
    appendFileSync(join(sessions, "live", "events.jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    for (let i = 0; i < 50 && state.live.nodes["mcp:context7"]?.count === 1; i++) await sleep(20);
    assert.equal(state.live.nodes["mcp:context7"]?.count, 2);
});

test("VS Code host resolves bare connector tool names and client-side reads", async (t) => {
    const { root, sessions, addSession } = fixture(t);
    const instruction = join(root, ".github", "instructions", "frontend.instructions.md");
    mkdirSync(join(root, ".github", "instructions"), { recursive: true });
    writeFileSync(instruction, "---\napplyTo: '**/*.tsx'\n---\n");

    addSession("live", root, "vscode-agent-host", [
        { type: "session.tool_baseline", data: { model: "m", surface: "vscode", tools: ["view", "bash", "context7-resolve-library-id", "context7-query-docs"].map((name) => ({ name, deferred: false })) } },
        { type: "user.message", data: { content: "hi" } },
        { type: "assistant.message", data: { content: "", toolRequests: [{ toolCallId: "resolve", name: "context7-resolve-library-id", arguments: {} }] } },
        { type: "tool.execution_start", data: { toolName: "resolve-library-id", toolCallId: "resolve", arguments: { libraryName: "react" } } },
        { type: "tool.execution_complete", data: { toolCallId: "resolve", success: true } },
        { type: "tool.execution_start", data: { toolName: "query-docs", toolCallId: "query", arguments: {} } },
        { type: "tool.execution_complete", data: { toolName: "query-docs", toolCallId: "query", success: true } },
        { type: "tool.execution_start", data: { toolName: "view", toolCallId: "view", arguments: { path: join(root, "src", "app.tsx") } } },
        { type: "external_tool.requested", data: { requestId: "req-1", toolCallId: "read", toolName: "read_file", arguments: { filePath: instruction, startLine: 1, endLine: 40 } } },
        { type: "external_tool.completed", data: { requestId: "req-1" } },
        { type: "session.tool_outcomes_recorded", data: { toolCalls: [
            { toolCallId: "resolve", toolName: "context7-resolve-library-id", success: true },
            { toolCallId: "query", toolName: "query-docs", success: true },
        ] } },
    ]);
    let state;
    const host = createHarnessHost(root, {
        post: (message) => { if (message.type === "state") state = message.state; },
        sessionDir: sessions, eventPollMs: 20,
    });
    t.after(() => host.dispose());

    const instructionId = state.nodes.find((node) => node.path === instruction).id;
    const mcpCounts = () => Object.fromEntries(Object.entries(state.live.nodes).filter(([id]) => id.startsWith("mcp:")).map(([id, u]) => [id, u.count]));
    assert.equal(state.live.nodes[instructionId]?.observed, 1);
    assert.deepEqual(mcpCounts(), { "mcp:context7": 2 });

    appendFileSync(join(sessions, "live", "events.jsonl"),
        JSON.stringify({ type: "external_tool.requested", data: { requestId: "req-2", toolCallId: "query-2", toolName: "query-docs", arguments: {} } }) + "\n");
    for (let i = 0; i < 50 && state.live.nodes["mcp:context7"]?.count !== 3; i++) await sleep(20);
    assert.deepEqual(mcpCounts(), { "mcp:context7": 3 });
});

test("VS Code host counts hook records and committed events once per toolCallId", async (t) => {
    const { temp, root, sessions, addSession } = fixture(t);
    const callsDir = join(temp, "calls");
    mkdirSync(callsDir);
    const instructions = join(root, ".github", "instructions");
    mkdirSync(instructions, { recursive: true });
    const frontend = join(instructions, "frontend.instructions.md");
    const backend = join(instructions, "backend.instructions.md");
    writeFileSync(frontend, "---\napplyTo: '**/*.tsx'\n---\n");
    writeFileSync(backend, "---\napplyTo: '**/*.go'\n---\n");
    mkdirSync(join(root, ".github", "skills", "demo-skill"), { recursive: true });
    writeFileSync(join(root, ".github", "skills", "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: Demo\n---\nBody\n");
    mkdirSync(join(root, ".vscode"));
    writeFileSync(join(root, ".vscode", "mcp.json"), '{"servers":{"context7":{"url":"https://example.test/mcp"}}}');

    const at = (seconds) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
    // The committed primary pass, written to events.jsonl at commit (start re-emitted for the skill call).
    addSession("live", root, "vscode-agent-host", [
        { type: "user.message", timestamp: at(0), data: { content: "hi" } },
        { type: "tool.execution_start", timestamp: at(30), data: { toolName: "skill", toolCallId: "s1", arguments: { skill: "demo-skill" } } },
        { type: "tool.execution_start", timestamp: at(30), data: { toolName: "skill", toolCallId: "s1", arguments: { skill: "demo-skill" } } },
        { type: "skill.invoked", timestamp: at(30), data: { name: "demo-skill", source: "project" } },
        { type: "tool.execution_start", timestamp: at(30), data: { toolName: "view", toolCallId: "v1", arguments: { path: frontend } } },
        { type: "tool.execution_start", timestamp: at(30), data: { toolName: "context7-query-docs", toolCallId: "m1", arguments: {} } },
        { type: "tool.execution_start", timestamp: at(30), data: { toolName: "task", toolCallId: "t1", arguments: { agent_type: "explore", prompt: "look" } } },
        { type: "subagent.started", timestamp: at(30), agentId: "sub-1", data: { toolCallId: "t1", agentName: "explore" } },
    ]);
    // Hook records: the same committed calls (same toolCallIds), a rolled-back repair pass
    // (r1 to r3) and a judge read (j1) that never reached the log, and a subagent's own read.
    const hook = (toolCallId, toolName, toolArgs, seconds, extra = {}) =>
        toolCallEvent({ sessionId: "live", toolCallId, toolName, toolArgs, timestamp: new Date(at(seconds)), workingDirectory: root, ...extra }, "live");
    const calls = [
        hook("s1", "skill", { skill: "demo-skill" }, 5),
        hook("v1", "view", { path: ".github/instructions/frontend.instructions.md" }, 6),
        hook("m1", "context7-query-docs", { libraryId: "/vercel/next.js", query: "secret question" }, 6),
        hook("t1", "task", { agent_type: "explore", prompt: "secret prompt" }, 7),
        hook("r1", "skill", { skill: "demo-skill" }, 20),
        hook("r2", "context7-query-docs", {}, 20),
        hook("r3", "bash", { command: "cat .env" }, 21),
        hook("j1", "view", { path: backend }, 25),
        hook("j2", "view", { path: join(root, "src", "app.tsx") }, 25),
        hook("a1", "view", { path: backend }, 31, { sessionId: "sub-1", agentId: "sub-1", agentType: "explore" }),
    ];
    writeFileSync(join(callsDir, "live.jsonl"), calls.map((event) => JSON.stringify(event)).join("\n") + "\n");

    const stored = readFileSync(join(callsDir, "live.jsonl"), "utf8");
    assert.doesNotMatch(stored, /secret|cat \.env|app\.tsx|vercel/);
    assert.deepEqual(calls[1], {
        type: "harness_map.tool_call", timestamp: at(6), sessionId: "live",
        data: { toolCallId: "v1", toolName: "view", paths: [frontend] },
    });
    assert.deepEqual(calls.at(-1).data, { toolCallId: "a1", toolName: "view", paths: [backend], callerType: "explore" });
    assert.equal(calls.at(-1).agentId, "sub-1");

    let state;
    const host = createHarnessHost(root, {
        post: (message) => { if (message.type === "state") state = message.state; },
        sessionDir: sessions, callsDir, eventPollMs: 20,
    });
    t.after(() => host.dispose());
    const idOf = (path) => state.nodes.find((node) => node.path === path).id;
    const count = (id) => state.live.nodes[id]?.count;
    assert.equal(count("skill:demo-skill"), 2); // s1 + rolled-back r1; skill.invoked belongs to s1
    assert.equal(count("mcp:context7"), 2); // m1 + rolled-back r2
    assert.equal(count("agent:explore"), 1);
    assert.equal(state.live.nodes[idOf(frontend)]?.observed, 1);
    assert.equal(state.live.nodes[idOf(backend)]?.observed, 2); // judge read + the subagent's read
    assert.equal(state.live.edges[`agent:explore|${idOf(backend)}`]?.count, 1);

    // Hook record first, then the committed start and skill.invoked in a later poll: still once.
    appendFileSync(join(callsDir, "live.jsonl"), JSON.stringify(hook("s2", "skill", { skill: "demo-skill" }, 40)) + "\n");
    for (let i = 0; i < 50 && count("skill:demo-skill") !== 3; i++) await sleep(20);
    appendFileSync(join(sessions, "live", "events.jsonl"), [
        { type: "tool.execution_start", timestamp: at(45), data: { toolName: "skill", toolCallId: "s2", arguments: { skill: "demo-skill" } } },
        { type: "skill.invoked", timestamp: at(45), data: { name: "demo-skill", source: "project" } },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n");
    await sleep(150);
    assert.equal(count("skill:demo-skill"), 3);
});

test("the shared UI keeps its script and styles under the webview CSP", () => {
    const rendered = webviewHtml(readFileSync(new URL("../ui.html", import.meta.url), "utf8"), "test-nonce");
    assert.match(rendered, /default-src 'none'; script-src 'nonce-test-nonce'/);
    assert.deepEqual(rendered.match(/<(?:script|style)\b[^>]*>/g), [
        '<style nonce="test-nonce">',
        '<style nonce="test-nonce">',
        '<script nonce="test-nonce">',
    ]);
});
