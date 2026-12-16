import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { COPILOT_HOME } from "./scan.mjs";
import { githubRequest, mapLimited, parseGitHubRemote } from "./workflows.mjs";

const exec = promisify(execFile);
const DEFAULT_CACHE_DIR = join(COPILOT_HOME, "extensions", "harness-map", "artifacts", "cloud-agent");
const CACHE_VERSION = 1;
export const CLOUD_CACHE_TTL_MS = 60 * 60 * 1000;
const CAPI_URL = "https://api.githubcopilot.com";
const MAX_LOG_BYTES = 32 * 1024 * 1024;
const FINISHED = new Set(["completed", "failed", "cancelled", "timed_out"]);
export const SETUP_STEPS_PATH = ".github/workflows/copilot-setup-steps.yml";
const agentPRsQuery = (first) => `query($q:String!) {
  search(query:$q,type:ISSUE,first:${first}) {
    nodes { ... on PullRequest { number title url fullDatabaseId } }
  }
}`;

const parseJson = (text) => {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
};

// Cloud agent logs stream each tool call more than once: arguments first, then its result.
export function parseSessionLog(text) {
    const calls = new Map();
    for (const line of String(text || "").split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const chunk = parseJson(line.slice(6));
        for (const choice of chunk?.choices || []) {
            const delta = choice?.delta || {};
            const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
            for (const call of toolCalls) {
                if (!call?.id || !call.function?.name) continue;
                const entry = calls.get(call.id) || { name: call.function.name, args: "", content: "" };
                const args = typeof call.function.arguments === "string" ? call.function.arguments : "";
                if (args.length > entry.args.length) entry.args = args;
                if (toolCalls.length === 1 && typeof delta.content === "string" && delta.content) entry.content = delta.content;
                calls.set(call.id, entry);
            }
        }
    }
    const servers = new Map();
    const toolServer = new Map();
    for (const call of calls.values()) {
        if (call.name !== "run_setup") continue;
        const args = parseJson(call.args);
        const server = args?.details?.type === "mcp_setup" && String(args.name || "").match(/^Start '(.+)' MCP server$/)?.[1];
        if (!server) continue;
        for (const tool of Object.keys(args.details.toolNamesToDisplayNames || {})) toolServer.set(tool, server);
        const started = call.content.match(/MCP server started successfully\b[^\n]*?\bwith (\d+) tools?/);
        servers.set(server, {
            name: server,
            status: started ? "started" : call.content ? "failed" : "unknown",
            tools: started ? Number(started[1]) : null,
        });
    }
    const names = [...servers.keys()].sort((a, b) => b.length - a.length);
    const tools = Object.create(null);
    const mcpCalls = Object.create(null);
    const skills = new Map();
    const agents = Object.create(null);
    const addSkill = (name, how) => {
        if (!name || !/^[\w.-]+$/.test(name)) return;
        if (!skills.has(name) || how === "invoked") skills.set(name, how);
    };
    for (const call of calls.values()) {
        if (call.name === "run_setup") continue;
        tools[call.name] = (tools[call.name] || 0) + 1;
        const server = toolServer.get(call.name) || names.find((name) => call.name.startsWith(`${name}-`));
        if (server) mcpCalls[server] = (mcpCalls[server] || 0) + 1;
        if (call.name === "skill") {
            const args = parseJson(call.args);
            addSkill(args?.skill || args?.name, "invoked");
        }
        if (call.name === "task") {
            const agent = parseJson(call.args)?.agent_type;
            if (typeof agent === "string" && /^[\w.:-]+$/.test(agent)) agents[agent] = (agents[agent] || 0) + 1;
        }
        for (const match of call.args.matchAll(/skills\/([\w.-]+)\/SKILL\.md/g)) addSkill(match[1], "read");
    }
    return {
        mcp: [...servers.values()].sort((a, b) => a.name.localeCompare(b.name)),
        tools: { ...tools },
        mcpCalls: { ...mcpCalls },
        skills: [...skills].map(([name, how]) => ({ name, how })).sort((a, b) => a.name.localeCompare(b.name)),
        agents: { ...agents },
    };
}

async function ghToken(repo) {
    try {
        const { stdout } = await exec("gh", ["auth", "token", "--hostname", repo.host], { encoding: "utf8", timeout: 10000 });
        const token = stdout.trim();
        if (token) return token;
    } catch (error) {
        if (error.code === "ENOENT") throw new Error("GitHub CLI (gh) is required to load cloud agent sessions.");
    }
    throw new Error("GitHub CLI authentication is required. Sign in to gh for this repository's host.");
}

async function capiRequest(token, path) {
    const response = await fetch(`${CAPI_URL}${path}`, {
        headers: { Authorization: `Bearer ${token}`, "Copilot-Integration-Id": "copilot-4-cli" },
        signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw Object.assign(new Error(`Copilot API request failed (HTTP ${response.status})`), { status: response.status });
    if (Number(response.headers.get("content-length")) > MAX_LOG_BYTES) throw new Error("The session log is too large to analyze.");
    const text = await response.text();
    if (text.length > MAX_LOG_BYTES) throw new Error("The session log is too large to analyze.");
    return text;
}

async function environmentNames(request, repo, kind) {
    try {
        const result = await request(repo, `repos/${repo.owner}/${repo.name}/environments/copilot/${kind}?per_page=100`);
        return { status: "ok", names: (result[kind] || []).map((item) => item.name).filter((name) => typeof name === "string").sort() };
    } catch (error) {
        return { status: error.status === 404 ? "not_found" : "unavailable", names: [] };
    }
}

const sessionSummary = (session) => ({
    id: session.id, name: session.name, state: session.state, updatedAt: session.updatedAt, url: session.url,
    pr: session.pr, mcp: session.mcp, tools: session.tools, mcpCalls: session.mcpCalls, skills: session.skills, agents: session.agents,
    ...(session.error ? { error: session.error } : {}),
});

export function createCloudAgentService(root, {
    request = githubRequest, capi = capiRequest, token = ghToken, resolve, now = Date.now,
    cacheDir = DEFAULT_CACHE_DIR, maxPRs = 10, maxSessions = 15,
} = {}) {
    let value, loaded, pending, remotePromise;
    const repository = async () => {
        remotePromise ||= resolve ? resolve() : exec("git", ["config", "--get", "remote.origin.url"], { cwd: root, encoding: "utf8", timeout: 5000 })
            .then(({ stdout }) => parseGitHubRemote(stdout));
        return { ...await remotePromise, root };
    };
    const cacheFile = (repo) => join(cacheDir, `${createHash("sha256").update(`${repo.host}/${repo.owner}/${repo.name}`).digest("hex")}.json`);
    async function readCache(repo) {
        if (!cacheDir) return;
        loaded ||= readFile(cacheFile(repo), "utf8").then((text) => {
            const stored = JSON.parse(text);
            if (stored?.version === CACHE_VERSION && Number.isFinite(stored.time) && Array.isArray(stored.data?.sessions)) value ||= { time: stored.time, data: stored.data };
        }).catch((error) => {
            if (error.code !== "ENOENT") console.warn(`Harness Map ignored cloud agent cache: ${error.message}`);
        });
        return loaded;
    }
    async function writeCache(repo) {
        if (!cacheDir) return;
        try {
            await mkdir(cacheDir, { recursive: true });
            const file = cacheFile(repo);
            const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
            await writeFile(temporary, JSON.stringify({ version: CACHE_VERSION, ...value }));
            await rename(temporary, file);
        } catch (error) {
            console.warn(`Harness Map could not persist cloud agent cache: ${error.message}`);
        }
    }
    async function load(repo) {
        const previous = new Map((value?.data.sessions || []).map((session) => [session.id, session]));
        const [secrets, variables] = await Promise.all([environmentNames(request, repo, "secrets"), environmentNames(request, repo, "variables")]);
        const data = {
            repo: `${repo.owner}/${repo.name}`, host: repo.host, fetchedAt: new Date(now()).toISOString(),
            setupSteps: existsSync(join(root, SETUP_STEPS_PATH)), environment: { secrets, variables },
            sessions: [], prsScanned: 0, sessionsFound: 0, sessionsError: "",
        };
        if (repo.host !== "github.com") {
            data.sessionsError = "Cloud agent session logs are only available for github.com repositories.";
            return data;
        }
        try {
            const auth = await token(repo);
            const search = await request(repo, "graphql", {
                q: `repo:${repo.owner}/${repo.name} is:pr author:app/copilot-swe-agent sort:updated-desc`,
            }, agentPRsQuery(Math.max(1, Math.min(50, Math.trunc(maxPRs)))));
            const prs = (search.data?.search?.nodes || []).filter((pr) => pr?.fullDatabaseId);
            data.prsScanned = prs.length;
            const found = (await mapLimited(prs, async (pr) => {
                try {
                    const resource = JSON.parse(await capi(auth, `/agents/resource/pull/${encodeURIComponent(pr.fullDatabaseId)}`));
                    return (resource.sessions || []).filter((session) => typeof session?.id === "string").map((session) => ({
                        id: session.id, name: String(session.name || ""), state: String(session.state || "unknown"),
                        updatedAt: Number(session.last_updated_at) ? new Date(session.last_updated_at * 1000).toISOString() : null,
                        url: `${pr.url}/agent-sessions/${encodeURIComponent(session.id)}`,
                        pr: { number: pr.number, title: pr.title, url: pr.url },
                    }));
                } catch {
                    return [];
                }
            })).flat().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
            data.sessionsFound = found.length;
            data.sessions = await mapLimited(found.slice(0, maxSessions), async (session) => {
                const cached = previous.get(session.id);
                if (cached && !cached.error && cached.state === session.state && FINISHED.has(session.state)) return { ...cached, ...session };
                try {
                    return sessionSummary({ ...session, ...parseSessionLog(await capi(auth, `/agents/sessions/${encodeURIComponent(session.id)}/logs`)) });
                } catch (error) {
                    return sessionSummary({ ...session, mcp: [], tools: {}, mcpCalls: {}, skills: [], agents: {}, error: error.status ? `Logs unavailable (HTTP ${error.status})` : "Logs unavailable" });
                }
            });
        } catch (error) {
            data.sessionsError = error.message;
        }
        return data;
    }
    return {
        async snapshot(refresh = false) {
            const repo = await repository();
            await readCache(repo);
            if (!refresh && value && now() - value.time < CLOUD_CACHE_TTL_MS) return { ...value.data, stale: false };
            if (!refresh && value) return { ...value.data, stale: true };
            pending ||= load(repo).then(async (data) => {
                value = { time: now(), data };
                await writeCache(repo);
                return data;
            }).finally(() => { pending = null; });
            return pending;
        },
    };
}
