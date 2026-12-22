import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCallLog, currentHarness } from "./usage.mjs";

test("inventory keeps only current components and this session's runtime-only nodes", () => {
    const scanNodes = [
        { id: "session:session", kind: "session", source: "builtin", sources: ["builtin"], meta: {} },
        { id: "agent:explore", kind: "agent", source: "builtin", sources: ["builtin"], meta: {} },
        { id: "skill:review", kind: "skill", source: "repo", sources: ["repo"], meta: {} },
    ];
    const history = {
        sessions: 4,
        nodes: {
            "agent:explore": { count: 3, last: "2026-12-01", sessions: 2 },
            "agent:coder": { count: 9, last: "2026-11-01", sessions: 3 },
        },
        edges: {
            "session:session|agent:explore": { count: 3, last: "2026-12-01" },
            "session:session|agent:coder": { count: 9, last: "2026-11-01" },
            "agent:designer|skill:review": { count: 1, last: "2026-11-01" },
        },
        extraNodes: {
            "agent:coder": { id: "agent:coder", kind: "agent", name: "coder", label: "Coder", source: "runtime" },
            "agent:designer": { id: "agent:designer", kind: "agent", name: "designer", label: "Designer", source: "runtime" },
        },
    };
    const sessionExtras = {
        "agent:unattributed": { id: "agent:unattributed", kind: "agent", name: "Unattributed subagent", label: "Unattributed subagent", source: "runtime" },
        "agent:explore": { id: "agent:explore", kind: "agent", name: "explore", label: "explore", source: "runtime" },
    };

    const { nodes, history: shown } = currentHarness(scanNodes, history, sessionExtras);

    assert.deepEqual(nodes.map((n) => n.id), ["session:session", "agent:explore", "skill:review", "agent:unattributed"]);
    assert.equal(nodes.find((n) => n.id === "agent:explore").runtimeOnly, undefined);
    assert.equal(nodes.find((n) => n.id === "agent:unattributed").runtimeOnly, true);
    assert.deepEqual(Object.keys(shown.nodes), ["agent:explore"]);
    assert.deepEqual(Object.keys(shown.edges), ["session:session|agent:explore"]);
    assert.equal(shown.sessions, 4);
    assert.ok(history.nodes["agent:coder"] && history.extraNodes["agent:designer"], "persisted history is not modified");
});

test("call log appends in order and prunes old session files", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "harness-map-calls-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const old = join(dir, "old.jsonl");
    writeFileSync(old, "{}\n");
    const recent = join(dir, "recent.jsonl");
    writeFileSync(recent, "{}\n");
    const longAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
    utimesSync(old, longAgo, longAgo);
    const log = createCallLog("current", { dir });
    log.append({ n: 1 });
    await log.append({ n: 2 });
    assert.deepEqual(readFileSync(log.file, "utf8").trim().split("\n").map((line) => JSON.parse(line).n), [1, 2]);
    assert.equal(existsSync(old), false);
    assert.equal(existsSync(recent), true);
});
