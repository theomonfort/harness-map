import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CACHE_TTL_MS, createWorkflowService as createService, parseGitHubRemote, workflowDefinition, workflowIds } from "./workflows.mjs";

function createWorkflowService(root, options = {}) {
    return createService(root, { cacheDir: null, ...options });
}

async function withCache(callback) {
    const cacheDir = await mkdtemp(join(tmpdir(), "harness-map-workflows-"));
    try {
        await callback(cacheDir);
    } finally {
        await rm(cacheDir, { recursive: true, force: true });
    }
}

const repo = { host: "github.example.com", owner: "owner", name: "repo" };
const base = "repos/owner/repo";
const definitions = [
    { type: "file", name: "daily.md", path: ".github/workflows/daily.md", html_url: "https://github.example.com/owner/repo/blob/main/.github/workflows/daily.md" },
    { type: "file", name: "daily.lock.yml", path: ".github/workflows/daily.lock.yml" },
    { type: "file", name: "unused.md", path: ".github/workflows/unused.md" },
    { type: "file", name: "ordinary.yml", path: ".github/workflows/ordinary.yml" },
];
const workflow = { id: 12, name: "Daily fixes", path: ".github/workflows/daily.lock.yml", state: "active" };
const resolve = async () => repo;
const page = (bodies, hasNextPage = false, endCursor = null, totalCount = bodies.length) => ({
    data: { repository: { pullRequests: {
        nodes: bodies.map((body, index) => ({
            id: `${endCursor || "page"}-${index}`, body, updatedAt: "2026-01-01T00:00:00Z",
        })), totalCount, pageInfo: { hasNextPage, endCursor },
    } } },
});
const marker = (id) => `<!-- gh-aw-workflow-id: ${id} -->`;

test("origin parsing preserves host and repository for HTTPS, SSH and scp remotes", () => {
    for (const remote of [
        "https://github.example.com/owner/repo.git",
        "git@github.example.com:owner/repo.git",
        "ssh://git@github.example.com/owner/repo.git",
        "https://user:password@github.example.com/owner/repo/",
    ]) assert.deepEqual(parseGitHubRemote(remote), repo);
    for (const remote of ["/tmp/repo", "file:///owner/repo", "https://github.com/owner", "https://github.com/owner/repo/extra"]) {
        assert.throws(() => parseGitHubRemote(remote), /supported GitHub URL/);
    }
});

test("workflow attribution recognizes current and legacy markers exactly, once per PR", () => {
    assert.deepEqual([...workflowIds(`${marker("daily")}\n${marker("daily")}\n${marker("daily-extra")}
<!-- gh-aw-agentic-workflow: name: Daily, workflow_id: legacy, run_id: 1 -->`)],
    ["daily", "daily-extra", "legacy"]);
    assert.deepEqual([...workflowIds("gh-aw-workflow-id: daily\n<!-- gh-aw-workflow-call-id: owner/repo/caller -->")], []);
    assert.deepEqual([...workflowIds(null)], []);
});

test("definitions come from the default branch and join Actions by compiled path, not display name", async () => {
    const calls = [];
    const service = createWorkflowService("/repo", { resolve, request: async (target, endpoint) => {
        calls.push(endpoint);
        assert.equal(target.host, repo.host);
        if (endpoint === base) return { default_branch: "release/next" };
        if (endpoint.includes("/contents/")) return definitions;
        if (endpoint.includes("/actions/workflows?")) return { workflows: [{ ...workflow, path: `${workflow.path}@main` }] };
        if (endpoint.includes("/runs?")) return { workflow_runs: [{
            run_number: 4, status: "completed", conclusion: "success",
            created_at: "2026-12-10T00:00:00Z", html_url: "https://github.example.com/owner/repo/actions/runs/4",
            head_branch: "feature", event: "workflow_dispatch",
        }] };
        assert.fail(`Unexpected request: ${endpoint}`);
    } });
    const result = await service.workflows();
    assert.equal(result.workflows.length, 1);
    assert.equal(result.workflows[0].name, "Daily fixes");
    assert.equal(workflowDefinition(result, "daily").path, ".github/workflows/daily.md");
    assert.equal(workflowDefinition(result, "unused"), null);
    assert.equal(result.workflows[0].lastRun.number, 4);
    assert.equal(result.workflows[0].lastRun.branch, "feature");
    assert.ok(calls.includes(`${base}/contents/.github/workflows?ref=release%2Fnext`));
});

test("the Editor source must be a listed Markdown definition at its exact workflow path", () => {
    const snapshot = { workflows: [
        { id: "folder/daily", path: ".github/workflows/folder/daily.md" },
        { id: "../daily", path: ".github/workflows/../daily.md" },
        { id: "daily", path: ".github/workflows/daily.lock.yml" },
        { id: "instructions", path: ".github/instructions.md" },
    ] };
    for (const id of ["folder/daily", "../daily", "daily", "instructions", ""]) {
        assert.equal(workflowDefinition(snapshot, id), null);
    }
});

test("missing workflow directory is empty, while access failures remain errors", async () => {
    for (const status of [404, 403]) {
        const service = createWorkflowService("/repo", { resolve, request: async (_, endpoint) => {
            if (endpoint === base) return { default_branch: "main" };
            throw Object.assign(new Error("denied"), { status });
        } });
        if (status === 404) assert.deepEqual((await service.workflows()).workflows, []);
        else await assert.rejects(service.workflows(), /denied/);
    }
});

test("unregistered, disabled, never-run and failed run requests remain distinct", async () => {
    const service = createWorkflowService("/repo", { resolve, request: async (_, endpoint) => {
        if (endpoint === base) return { default_branch: "main" };
        if (endpoint.includes("/contents/")) return ["daily", "disabled", "unregistered"].flatMap((id) =>
            definitions.slice(0, 2).map((file) => ({ ...file, name: file.name.replace("daily", id), path: file.path.replace("daily", id) })));
        if (endpoint.includes("/actions/workflows?")) return { workflows: [
            workflow, { ...workflow, id: 13, name: "Disabled", path: ".github/workflows/disabled.lock.yml", state: "disabled_manually" },
        ] };
        if (endpoint.includes("/12/runs?")) throw new Error("Run access denied");
        return { workflow_runs: [] };
    } });
    const result = await service.workflows();
    const rows = Object.fromEntries(result.workflows.map((row) => [row.id, row]));
    assert.equal(rows.daily.runError, "Run access denied");
    assert.equal(rows.disabled.state, "disabled_manually");
    assert.equal(rows.disabled.lastRun, null);
    assert.equal(rows.disabled.runError, null);
    assert.equal(rows.unregistered.state, "not_registered");
});

test("Actions workflow discovery paginates beyond the first 100 definitions", async () => {
    const service = createWorkflowService("/repo", { resolve, request: async (_, endpoint) => {
        if (endpoint === base) return { default_branch: "main" };
        if (endpoint.includes("/contents/")) return definitions;
        if (endpoint.endsWith("page=1")) return { workflows: Array.from({ length: 100 }, (_, id) => ({ id, path: `other-${id}.yml` })) };
        if (endpoint.endsWith("page=2")) return { workflows: [workflow] };
        if (endpoint.includes("/12/runs?")) return { workflow_runs: [] };
        assert.fail(endpoint);
    } });
    assert.equal((await service.workflows()).workflows[0].state, "active");
});

test("merged PR scan follows all cursors and deduplicates repeated markers within each PR", async () => {
    const calls = [];
    const service = createWorkflowService("/repo", { resolve, request: async (_, endpoint, variables) => {
        assert.equal(endpoint, "graphql");
        calls.push(variables.after);
        return variables.after ? page([marker("daily")], false, null, 4)
            : page([`${marker("daily")}${marker("daily")}`, marker("daily-extra"), null], true, "next", 4);
    } });
    const result = await service.mergedPRs();
    assert.deepEqual(calls, [undefined, "next"]);
    assert.equal(result.counts.daily, 2);
    assert.equal(result.counts["daily-extra"], 1);
    assert.equal(result.scanned, 4);
    assert.equal(result.complete, true);
});

test("partial scans resume from their last cursor instead of starting over", async () => {
    let calls = 0;
    const service = createWorkflowService("/repo", { resolve, maxPages: 1, request: async (_, __, variables) => {
        calls++;
        return variables.after ? page([marker("daily")], false, null, 200) : page([marker("daily")], true, "next", 200);
    } });
    const result = await service.mergedPRs();
    assert.equal(result.complete, false);
    assert.equal(result.scanned, 1);
    assert.equal(result.total, 200);
    assert.equal(result.counts.daily, 1);
    const resumed = await service.mergedPRs(true);
    assert.equal(resumed.complete, true);
    assert.equal(resumed.scanned, 2);
    assert.equal(calls, 2);
});

test("time budget stops scanning with explicit partial results", async () => {
    let time = 0;
    let calls = 0;
    const service = createWorkflowService("/repo", { resolve, now: () => time, budgetMs: 100, request: async () => {
        calls++;
        time += 101;
        return page([], true, "next", 200);
    } });
    assert.equal((await service.mergedPRs()).complete, false);
    assert.equal(calls, 1);
});

test("a later page failure or GraphQL missing repository never turns into a zero count", async () => {
    const service = createWorkflowService("/repo", { resolve, request: async (_, __, variables) => {
        if (variables.after) throw new Error("Rate limited");
        return page([marker("daily")], true, "next", 200);
    } });
    await assert.rejects(service.mergedPRs(), /Rate limited/);
    const missing = createWorkflowService("/repo", { resolve, request: async () => ({ data: { repository: null } }) });
    await assert.rejects(missing.mergedPRs(), /did not return/);
});

test("concurrent loads deduplicate; successful PR cache expires after one hour and refresh bypasses it", async () => {
    let calls = 0, time = 0;
    const service = createWorkflowService("/repo", { resolve, now: () => time, request: async () => {
        calls++;
        return page([]);
    } });
    await Promise.all([service.mergedPRs(), service.mergedPRs(true)]);
    assert.equal(calls, 1);
    await service.mergedPRs();
    assert.equal(calls, 1);
    await service.mergedPRs(true);
    assert.equal(calls, 2);
    time = CACHE_TTL_MS + 1;
    assert.equal((await service.mergedPRs()).stale, true);
    assert.equal(calls, 2);
    await service.mergedPRs(true);
    assert.equal(calls, 3);
});

test("failed PR requests can be retried and arbitrary marker IDs do not inherit object properties", async () => {
    let calls = 0;
    const service = createWorkflowService("/repo", { resolve, request: async () => {
        if (++calls === 1) throw new Error("Offline");
        return page([marker("__proto__"), marker("constructor")]);
    } });
    await assert.rejects(service.mergedPRs(), /Offline/);
    const result = await service.mergedPRs();
    assert.equal(result.counts.__proto__, 1);
    assert.equal(result.counts.constructor, 1);
});

test("workflow snapshots persist across service restarts and stale data is returned before refresh", async () => {
    await withCache(async (cacheDir) => {
        let time = 0, calls = 0;
        const request = async (_, endpoint) => {
            calls++;
            if (endpoint === base) return { default_branch: "main" };
            if (endpoint.includes("/contents/")) return definitions;
            if (endpoint.includes("/actions/workflows?")) return { workflows: [workflow] };
            if (endpoint.includes("/runs?")) return { workflow_runs: [] };
            assert.fail(endpoint);
        };
        const first = createService("/repo", { resolve, request, now: () => time, cacheDir });
        const initial = await first.workflows();
        assert.equal(initial.workflows[0].name, workflow.name);
        const callsAfterInitialLoad = calls;

        time = CACHE_TTL_MS - 1;
        const reopened = createService("/repo", { resolve, request, now: () => time, cacheDir });
        assert.equal((await reopened.workflows()).stale, false);
        assert.equal(calls, callsAfterInitialLoad);

        time = CACHE_TTL_MS + 1;
        const restarted = createService("/repo", { resolve, request, now: () => time, cacheDir });
        const stale = await restarted.workflows();
        assert.equal(stale.stale, true);
        assert.equal(stale.workflows[0].name, workflow.name);
        assert.equal(calls, callsAfterInitialLoad);
        const refreshed = await restarted.workflows(true);
        assert.equal(refreshed.stale, undefined);
        assert.equal(calls, callsAfterInitialLoad + 4);
    });
});

test("partial PR scan cursor and counts survive service restarts", async () => {
    await withCache(async (cacheDir) => {
        const cursors = [];
        const first = createService("/repo", {
            resolve, maxPages: 1, cacheDir,
            request: async (_, __, variables) => {
                cursors.push(variables.after);
                return page([marker("daily")], true, "next", 200);
            },
        });
        const partial = await first.mergedPRs();
        assert.equal(partial.complete, false);
        assert.equal(partial.counts.daily, 1);

        const restarted = createService("/repo", {
            resolve, maxPages: 1, cacheDir,
            request: async (_, __, variables) => {
                cursors.push(variables.after);
                return page([marker("daily")], false, null, 200);
            },
        });
        const complete = await restarted.mergedPRs(true);
        assert.deepEqual(cursors, [undefined, "next"]);
        assert.equal(complete.complete, true);
        assert.equal(complete.counts.daily, 2);
        assert.equal(complete.scanned, 2);
    });
});

test("refresh updates recent merged PR markers without rescanning older pages", async () => {
    let calls = 0;
    const service = createWorkflowService("/repo", { resolve, request: async (_, __, variables) => {
        calls++;
        if (calls === 1) return {
            data: { repository: { pullRequests: {
                nodes: [
                    { id: "old", body: marker("old"), updatedAt: "2026-01-01T00:00:00Z" },
                    { id: "ancient", body: marker("ancient"), updatedAt: "2025-12-01T00:00:00Z" },
                ],
                totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null },
            } } },
        };
        assert.equal(variables.after, undefined);
        return {
            data: { repository: { pullRequests: {
                nodes: [
                    { id: "new", body: marker("new"), updatedAt: "2026-01-03T00:00:00Z" },
                    { id: "old", body: marker("revised"), updatedAt: "2026-01-01T00:00:00Z" },
                    { id: "ancient", body: marker("ancient"), updatedAt: "2025-12-01T00:00:00Z" },
                ],
                totalCount: 3, pageInfo: { hasNextPage: true, endCursor: "unused" },
            } } },
        };
    } });
    await service.mergedPRs();
    const refreshed = await service.mergedPRs(true);
    assert.equal(calls, 2);
    assert.equal(refreshed.complete, true);
    assert.equal(refreshed.scanned, 3);
    assert.deepEqual({ ...refreshed.counts }, { ancient: 1, new: 1, revised: 1 });
});
