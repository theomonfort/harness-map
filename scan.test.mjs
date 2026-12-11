import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import assert from "node:assert/strict";

const fixture = realpathSync(mkdtempSync(join(tmpdir(), "harness-map-scan-")));
after(() => rmSync(fixture, { recursive: true, force: true }));
const home = join(fixture, "home");
const repo = join(fixture, "repo");
process.env.HOME = process.env.USERPROFILE = home;
process.env.COPILOT_HOME = join(home, ".copilot");
process.env.GIT_CONFIG_GLOBAL = join(home, ".gitconfig");
process.env.GIT_CONFIG_NOSYSTEM = "1";
const { scanHarness } = await import("./scan.mjs");
const { createInstructionTracker } = await import("./instructions.mjs");

function put(root, path, text) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
}

const sharedText = "Use the fixture tooling for all work in this directory.";
put(repo, "AGENTS.md", sharedText);
put(repo, ".claude/CLAUDE.md", "Project memory");
put(repo, ".claude/agents/explore.md", "---\nname: explore\ntools: [github-mcp-server/search]\n---\nClaude-specific agent");
put(repo, ".claude/commands/team/check.md", "---\ndescription: Check the project\n---\nCheck");
put(home, ".claude/skills/personal/SKILL.md", "---\nname: personal\n---\nSkill");
put(repo, ".gemini/commands/check.toml", 'description = "Check"');
put(repo, ".gemini/settings.json", JSON.stringify({
    context: { fileName: [17, "../outside.md", "docs/context.md"] },
    mcpServers: "invalid",
    hooks: { BeforeTool: [] },
}));
put(repo, "docs/context.md", "Gemini instructions");
put(repo, "docs/AGENTS.md", "Nested shared instructions");
put(fixture, "outside.md", "Outside the checkout");
put(home, ".codex/config.toml", '[mcp_servers.github-mcp-server]\nurl = "https://example.test/?token=fixture-only"');
put(repo, ".cursor/rules/shared-text.mdc", sharedText);
put(repo, ".cursor/mcp.json", '{"mcpServers":{"bad":false,"valid":{"command":"fixture","args":"invalid"}}}');
put(repo, ".windsurf/rules/style.md", "---\ntrigger: always_on\n---\nStyle");
symlinkSync(join(repo, ".claude/commands"), join(repo, ".claude/commands/loop"), "dir");
execFileSync("git", ["init", "-q"], { cwd: repo });
execFileSync("git", ["add", "--", ".claude/CLAUDE.md", "docs/AGENTS.md"], { cwd: repo });

test("discovers all five additional harnesses without shadowing Copilot entries", () => {
    const { nodes, edges } = scanHarness(repo);
    const withPath = (root, path) => nodes.find((node) => node.path === join(root, path));
    const claudeAgent = withPath(repo, ".claude/agents/explore.md");
    const codexMcp = withPath(home, ".codex/config.toml");
    assert.deepEqual(claudeAgent.meta.harness, ["claude"]);
    assert.notEqual(claudeAgent.id, "agent:explore");
    assert.equal(nodes.find((node) => node.id === "agent:explore").source, "builtin");
    assert.equal(nodes.find((node) => node.id === "mcp:github-mcp-server").source, "builtin");
    assert.deepEqual(codexMcp.meta.harness, ["codex"]);
    assert.equal(codexMcp.description, "http");
    assert.ok(!edges.some((edge) => edge.from === claudeAgent.id && edge.to === "mcp:github-mcp-server"));
    assert.deepEqual(withPath(home, ".claude/skills/personal/SKILL.md").meta.harness, ["claude", "copilot"]);
    assert.equal(withPath(home, ".claude/skills/personal/SKILL.md").id, "skill:personal");
    assert.equal(withPath(repo, ".claude/commands/team/check.md").label, "/team:check");
    assert.deepEqual(withPath(repo, ".gemini/commands/check.toml").meta.harness, ["gemini"]);
    assert.ok(nodes.some((node) => node.kind === "hook" && node.meta.harness.includes("gemini")));
    assert.deepEqual(withPath(repo, ".cursor/rules/shared-text.mdc").meta.harness, ["cursor"]);
    assert.deepEqual(withPath(repo, ".windsurf/rules/style.md").meta.harness, ["windsurf"]);
});

test("skips malformed entries, avoids command symlink loops and deduplicates tracked instructions", () => {
    const { nodes } = scanHarness(repo);
    assert.deepEqual(nodes.filter((n) => n.kind === "command").map((n) => n.label), ["/team:check", "/check"]);
    assert.equal(nodes.filter((n) => n.path === join(repo, ".claude/CLAUDE.md")).length, 1);
    assert.ok(nodes.some((n) => n.id === "instruction:repo-docs/agents.md"));
    assert.ok(nodes.some((n) => n.path === join(repo, "docs/context.md")));
    assert.ok(!nodes.some((n) => n.path === join(fixture, "outside.md") || n.name === "bad"));
});

test("foreign rules aren't attributed to Copilot prompts just because their text matches", () => {
    const tracker = createInstructionTracker(repo);
    assert.deepEqual(tracker.inPrompt(sharedText), ["instruction:repo-agents.md"]);
    assert.equal(tracker.readBy(".cursor/rules/shared-text.mdc").length, 1);
});
