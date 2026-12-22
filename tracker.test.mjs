import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createTracker, toolCallEvent } from "./tracker.mjs";

test("canvas tracker counts hook calls live once and does not recount them after a reload", (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-map-tracker-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q", root]);
    mkdirSync(join(root, ".github", "instructions"), { recursive: true });
    const instruction = join(root, ".github", "instructions", "demo.instructions.md");
    writeFileSync(instruction, "---\napplyTo: '**/*.ts'\n---\n");
    const sessionId = `harness-map-test-${process.pid}`;
    const hook = (toolCallId, toolName, toolArgs) => toolCallEvent({ sessionId, toolCallId, toolName, toolArgs, timestamp: new Date() }, sessionId);
    const start = (toolCallId, toolName, args) => ({ type: "tool.execution_start", data: { toolCallId, toolName, arguments: args } });

    const live = createTracker({ cwd: root, persist: false });
    live.start(sessionId);
    live.restore([]);
    const count = (tracker, id) => tracker.buildState().live.nodes[id]?.count;
    live.onEvent({ type: "user.message", timestamp: new Date().toISOString(), data: { content: "hi" } });
    // App order: the live start arrives just before the hook, and Fusion re-emits it at commit.
    live.onEvent(start("s1", "skill", { skill: "demo-skill" }));
    live.onEvent(hook("s1", "skill", { skill: "demo-skill" }));
    live.onEvent(hook("v1", "view", { path: instruction })); // judge read, hook only
    live.onEvent(hook("r1", "skill", { skill: "demo-skill" })); // rolled-back repair call, hook only
    live.onEvent(start("s1", "skill", { skill: "demo-skill" }));
    live.onEvent({ type: "skill.invoked", data: { name: "demo-skill", source: "project" } });
    assert.equal(count(live, "skill:demo-skill"), 2);
    const instructionId = live.buildState().nodes.find((node) => node.path === instruction).id;
    assert.equal(live.buildState().live.nodes[instructionId]?.observed, 1);

    // After a reload, records already counted (hook-only or not yet committed) stay counted once.
    const reloaded = createTracker({ cwd: root, persist: false });
    reloaded.start(sessionId);
    reloaded.restore([hook("s2", "skill", { skill: "demo-skill" }), hook("v2", "view", { path: instruction })]);
    reloaded.onEvent(start("s2", "skill", { skill: "demo-skill" }));
    reloaded.onEvent({ type: "skill.invoked", data: { name: "demo-skill", source: "project" } });
    reloaded.onEvent(start("v2", "view", { path: instruction }));
    assert.equal(count(reloaded, "skill:demo-skill"), undefined);
    assert.equal(count(reloaded, instructionId), undefined);
    reloaded.onEvent(start("s3", "skill", { skill: "demo-skill" }));
    assert.equal(count(reloaded, "skill:demo-skill"), 1);
});
