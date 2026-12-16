import { test } from "node:test";
import assert from "node:assert/strict";
import { createCloudAgentService, parseSessionLog } from "./cloud.mjs";

const call = (id, name, args, content) => `data: ${JSON.stringify({
    choices: [{ delta: { role: "assistant", ...(content ? { content } : {}), tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] } }],
})}`;
const setup = (id, server, tools, content) => call(id, "run_setup", {
    name: `Start '${server}' MCP server`,
    details: { type: "mcp_setup", ...(tools ? { toolNamesToDisplayNames: Object.fromEntries(tools.map((tool) => [tool, tool])) } : {}) },
}, content);

test("parseSessionLog merges repeated tool calls and reads MCP startup results", () => {
    const log = [
        setup("a", "my-mcp", ["my-mcp-x-search"]),
        setup("a", "my-mcp", null, "MCP server started successfully (version 1) with 3 tools\n\n- my-mcp/search"),
        setup("b", "my", ["my-thing"]),
        setup("b", "my", null, "Error: spawn npx ENOENT"),
        setup("c", "pending"),
        call("t1", "my-mcp-x-search", { q: 1 }),
        call("t1", "my-mcp-x-search", { q: 1 }, "result"),
        call("t2", "bash", { command: "cat .github/skills/deploy/SKILL.md" }),
        call("t3", "skill", { skill: "review" }),
        call("t4", "view", { path: "/w/.github/skills/review/SKILL.md" }),
        call("t5", "task", { agent_type: "explore" }),
        'data: {"role":"tool","tool_call_id":"t2","content":"..."}',
        "data: not json",
    ].join("\n\n");
    const parsed = parseSessionLog(log);
    assert.deepEqual(parsed.mcp, [
        { name: "my", status: "failed", tools: null },
        { name: "my-mcp", status: "started", tools: 3 },
        { name: "pending", status: "unknown", tools: null },
    ]);
    assert.deepEqual(parsed.tools, { "my-mcp-x-search": 1, bash: 1, skill: 1, view: 1, task: 1 });
    assert.deepEqual(parsed.mcpCalls, { "my-mcp": 1 });
    assert.deepEqual(parsed.skills, [{ name: "deploy", how: "read" }, { name: "review", how: "invoked" }]);
    assert.deepEqual(parsed.agents, { explore: 1 });
});

test("cloud agent service reuses finished session summaries and retries failed logs", async () => {
    let logRequests = 0;
    let failLog = true;
    const capi = async (_token, path) => {
        if (path.startsWith("/agents/resource/pull/")) {
            return JSON.stringify({ sessions: [
                { id: "s1", name: "One", state: "completed", last_updated_at: 2 },
                { id: "s2", name: "Two", state: "completed", last_updated_at: 1 },
            ] });
        }
        logRequests++;
        if (path.includes("s2") && failLog) throw Object.assign(new Error("gone"), { status: 404 });
        return call("x", "bash", { command: "ls" });
    };
    const request = async (_repo, endpoint) => {
        if (endpoint === "graphql") return { data: { search: { nodes: [{ number: 7, title: "PR", url: "https://github.com/o/r/pull/7", fullDatabaseId: "99" }] } } };
        throw Object.assign(new Error("missing"), { status: 404 });
    };
    const service = createCloudAgentService("/nonexistent", {
        request, capi, token: async () => "t", cacheDir: null,
        resolve: async () => ({ host: "github.com", owner: "o", name: "r" }),
    });
    const first = await service.snapshot();
    assert.equal(first.sessions[0].id, "s1");
    assert.deepEqual(first.sessions[0].tools, { bash: 1 });
    assert.equal(first.sessions[1].error, "Logs unavailable (HTTP 404)");
    assert.equal(first.environment.secrets.status, "not_found");
    assert.equal(first.sessions[0].url, "https://github.com/o/r/pull/7/agent-sessions/s1");
    failLog = false;
    const second = await service.snapshot(true);
    assert.equal(logRequests, 3);
    assert.equal(second.sessions[1].error, undefined);
});

test("cloud agent sessions are skipped outside github.com", async () => {
    const service = createCloudAgentService("/nonexistent", {
        request: async () => ({ secrets: [{ name: "COPILOT_MCP_KEY" }], variables: [] }),
        capi: async () => assert.fail("CAPI should not be called"), cacheDir: null,
        resolve: async () => ({ host: "ghe.example.com", owner: "o", name: "r" }),
    });
    const data = await service.snapshot();
    assert.match(data.sessionsError, /github\.com/);
    assert.deepEqual(data.environment.secrets, { status: "ok", names: ["COPILOT_MCP_KEY"] });
});
