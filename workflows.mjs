import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { COPILOT_HOME } from "./scan.mjs";

const exec = promisify(execFile);
const DEFAULT_CACHE_DIR = join(COPILOT_HOME, "extensions", "harness-map", "artifacts", "workflows");
const CACHE_VERSION = 3;
export const CACHE_TTL_MS = 60 * 60 * 1000;
const MERGED_PRS = `query($owner:String!,$name:String!,$after:String) {
  repository(owner:$owner,name:$name) {
    pullRequests(states:MERGED,first:100,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}) {
      totalCount nodes { id body updatedAt } pageInfo { hasNextPage endCursor }
    }
  }
}`;

export function parseGitHubRemote(remote) {
    const normalized = remote.trim().replace(/^git@([^:]+):/, "https://$1/");
    let url;
    try {
        url = new URL(normalized);
    } catch {
        throw new Error("The origin remote is not a supported GitHub URL.");
    }
    const parts = url.pathname.replace(/^\//, "").replace(/\/$/, "").replace(/\.git$/, "").split("/");
    if (!["https:", "ssh:"].includes(url.protocol) || parts.length !== 2 ||
        !parts.every((part) => /^[\w.-]+$/.test(part)) || !url.hostname) {
        throw new Error("The origin remote is not a supported GitHub URL.");
    }
    return { host: url.hostname, owner: parts[0], name: parts[1] };
}

export async function githubRequest(repo, endpoint, variables, query = MERGED_PRS) {
    const args = ["api", "--hostname", repo.host, endpoint];
    if (variables) {
        args.push("-f", `query=${query}`);
        for (const [key, value] of Object.entries(variables)) {
            if (value != null) args.push("-f", `${key}=${value}`);
        }
    }
    try {
        const { stdout } = await exec("gh", args, {
            cwd: repo.root, encoding: "utf8", timeout: 20000, maxBuffer: 16 * 1024 * 1024,
        });
        const data = JSON.parse(stdout);
        if (data.errors?.length) throw new Error(data.errors.map((error) => error.message).join("; "));
        return data;
    } catch (error) {
        if (error.code === "ENOENT") throw new Error("GitHub CLI (gh) is required to load workflow data.");
        const status = String(error.stderr || "").match(/HTTP (\d{3})/)?.[1];
        const message = status === "401" ? "GitHub CLI authentication is required. Sign in to gh for this repository's host."
            : status === "403" ? "GitHub access was denied or rate-limited. Check gh permissions for this repository."
            : error.killed ? "The GitHub request timed out. Try refreshing."
            : `GitHub request failed${status ? ` (HTTP ${status})` : ""}: ${error.message}`;
        throw Object.assign(new Error(message), { status: Number(status) || undefined });
    }
}

export function workflowIds(body) {
    const ids = new Set();
    for (const match of String(body || "").matchAll(/<!--\s*gh-aw-workflow-id:\s*([^\s<>]+)\s*-->/g)) ids.add(match[1]);
    for (const marker of String(body || "").matchAll(/<!--\s*gh-aw-agentic-workflow:([\s\S]*?)-->/g)) {
        const id = marker[1].match(/(?:^|,)\s*workflow_id:\s*([^\s,<>]+)/)?.[1];
        if (id) ids.add(id);
    }
    return ids;
}

export function workflowDefinition(snapshot, id) {
    if (!id || /[/\\\0]/.test(id)) return null;
    return snapshot?.workflows.find((workflow) => workflow.id === id &&
        workflow.path === `.github/workflows/${id}.md`) ?? null;
}

export async function mapLimited(items, callback) {
    const results = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await callback(items[index]);
        }
    }));
    return results;
}

export function createWorkflowService(root, {
    request = githubRequest, resolve, now = Date.now, maxPages = 50, budgetMs = 60000,
    cacheDir = DEFAULT_CACHE_DIR,
} = {}) {
    const cache = new Map();
    const pending = new Map();
    const loaded = new Map();
    let remotePromise;
    const resolveRemote = resolve || (async () => {
        const { stdout } = await exec("git", ["config", "--get", "remote.origin.url"], { cwd: root, encoding: "utf8", timeout: 5000 });
        return parseGitHubRemote(stdout);
    });
    const repository = async () => {
        remotePromise ||= resolveRemote();
        return { ...await remotePromise, root };
    };
    const cacheFile = (repo, key) => {
        const id = createHash("sha256").update(`${repo.host}/${repo.owner}/${repo.name}`).digest("hex");
        return join(cacheDir, `${id}-${key}.json`);
    };
    async function readCache(repo, key) {
        if (!cacheDir) return;
        if (!loaded.has(key)) {
            loaded.set(key, (async () => {
                try {
                    const stored = JSON.parse(await readFile(cacheFile(repo, key), "utf8"));
                    const validData = key === "workflows"
                        ? Array.isArray(stored?.data?.workflows)
                        : stored?.data?.counts && typeof stored.data.counts === "object" &&
                            Number.isFinite(stored.data.scanned) && Number.isFinite(stored.data.total) &&
                            typeof stored.data.complete === "boolean" &&
                            stored.data.prMarkers && typeof stored.data.prMarkers === "object";
                    if (stored?.version === CACHE_VERSION && Number.isFinite(stored.time) && validData) {
                        cache.set(key, { time: stored.time, data: stored.data });
                    }
                } catch (error) {
                    if (error.code !== "ENOENT" && error instanceof SyntaxError) {
                        console.warn(`Harness Map ignored invalid ${key} cache: ${error.message}`);
                    } else if (error.code !== "ENOENT") {
                        console.warn(`Harness Map could not read ${key} cache: ${error.message}`);
                    }
                }
            })());
        }
        return loaded.get(key);
    }
    async function writeCache(repo, key, value) {
        if (!cacheDir) return;
        try {
            await mkdir(cacheDir, { recursive: true });
            const file = cacheFile(repo, key);
            const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
            await writeFile(temporary, JSON.stringify({ version: CACHE_VERSION, ...value }));
            await rename(temporary, file);
        } catch (error) {
            console.warn(`Harness Map could not persist ${key} cache: ${error.message}`);
        }
    }
    async function saveProgress(repo, key, data) {
        const value = { time: now(), data };
        cache.set(key, value);
        await writeCache(repo, key, value);
    }
    async function cached(key, ttl, refresh, load) {
        const repo = await repository();
        await readCache(repo, key);
        const value = cache.get(key);
        if (!refresh && value && value.data.complete !== false && now() - value.time < ttl) {
            return { ...value.data, stale: false };
        }
        if (!refresh && value) return { ...value.data, stale: true };
        if (pending.has(key)) return pending.get(key);
        const promise = load().then((data) => {
            const value = { time: now(), data };
            cache.set(key, value);
            return writeCache(repo, key, value).then(() => data);
        }).finally(() => pending.delete(key));
        pending.set(key, promise);
        return promise;
    }
    return {
        workflows(refresh = false) {
            return cached("workflows", CACHE_TTL_MS, refresh, async () => {
                const repo = await repository();
                const base = `repos/${repo.owner}/${repo.name}`;
                const metadata = await request(repo, base);
                let files;
                try {
                    files = await request(repo, `${base}/contents/.github/workflows?ref=${encodeURIComponent(metadata.default_branch)}`);
                } catch (error) {
                    if (error.status !== 404) throw error;
                    files = [];
                }
                if (!Array.isArray(files)) throw new Error("GitHub did not return a workflow directory.");
                if (files.length >= 1000) throw new Error("The workflow directory exceeds GitHub's listing limit.");
                const paths = new Set(files.filter((file) => file.type === "file").map((file) => file.path));
                const definitions = files.filter((file) => file.type === "file" && file.name.endsWith(".md") &&
                    paths.has(file.path.replace(/\.md$/, ".lock.yml")));
                const workflows = [];
                if (definitions.length) {
                    for (let page = 1; ; page++) {
                        const result = await request(repo, `${base}/actions/workflows?per_page=100&page=${page}`);
                        workflows.push(...result.workflows);
                        if (result.workflows.length < 100) break;
                    }
                }
                const entries = await mapLimited(definitions, async (file) => {
                    const id = file.name.replace(/\.md$/, "");
                    const compiledPath = file.path.replace(/\.md$/, ".lock.yml");
                    const workflow = workflows.find((item) => item.path.split("@")[0] === compiledPath);
                    const entry = {
                        id, name: workflow?.name || id, path: file.path, url: file.html_url,
                        state: workflow?.state || "not_registered", lastRun: null, runError: null,
                    };
                    if (!workflow) return entry;
                    try {
                        const result = await request(repo, `${base}/actions/workflows/${workflow.id}/runs?per_page=1`);
                        const run = result.workflow_runs[0];
                        if (run) entry.lastRun = {
                            number: run.run_number, status: run.status, conclusion: run.conclusion,
                            time: run.run_started_at || run.created_at, url: run.html_url,
                            branch: run.head_branch, event: run.event,
                        };
                    } catch (error) {
                        entry.runError = error.message;
                    }
                    return entry;
                });
                return {
                    repo: `${repo.owner}/${repo.name}`, host: repo.host, branch: metadata.default_branch,
                    fetchedAt: new Date(now()).toISOString(), workflows: entries.sort((a, b) => a.name.localeCompare(b.name)),
                };
            });
        },
        mergedPRs(refresh = false) {
            return cached("prs", CACHE_TTL_MS, refresh, async () => {
                const repo = await repository();
                const previous = cache.get("prs")?.data;
                const resume = previous?.complete === false && previous.cursor ? previous : null;
                const checkpoint = resume || (previous?.complete && previous.watermark ? previous : null);
                const counts = Object.assign(Object.create(null), checkpoint?.counts);
                const prMarkers = Object.assign(Object.create(null), checkpoint?.prMarkers);
                const cutoff = resume ? resume.cutoff : checkpoint?.watermark;
                const started = now();
                let after = resume?.cursor, scanned = checkpoint?.scanned || 0;
                let total = checkpoint?.total || 0, complete = false;
                let watermark = checkpoint?.watermark || null;
                for (let page = 0; page < maxPages; page++) {
                    const result = await request(repo, "graphql", { owner: repo.owner, name: repo.name, after });
                    const connection = result.data?.repository?.pullRequests;
                    if (!connection) throw new Error("GitHub did not return merged pull requests.");
                    total = connection.totalCount;
                    for (const pr of connection.nodes) {
                        if (cutoff && pr.updatedAt < cutoff) {
                            complete = true;
                            break;
                        }
                        const ids = [...workflowIds(pr.body)];
                        const oldIds = prMarkers[pr.id];
                        if (oldIds) {
                            for (const id of oldIds) {
                                if (counts[id] <= 1) delete counts[id];
                                else counts[id]--;
                            }
                        } else {
                            scanned++;
                        }
                        for (const id of ids) counts[id] = (counts[id] || 0) + 1;
                        prMarkers[pr.id] = ids;
                        if (pr.updatedAt && (!watermark || pr.updatedAt > watermark)) watermark = pr.updatedAt;
                    }
                    if (complete || !connection.pageInfo.hasNextPage) {
                        after = undefined;
                        if (cutoff && scanned !== total) {
                            // History changed outside the incremental window. Rebuild instead of publishing inconsistent counts.
                            for (const id of Object.keys(counts)) delete counts[id];
                            for (const id of Object.keys(prMarkers)) delete prMarkers[id];
                            scanned = 0;
                            watermark = null;
                            complete = false;
                        } else {
                            complete = true;
                        }
                    } else {
                        const cursor = connection.pageInfo.endCursor;
                        if (!cursor || cursor === after) throw new Error("GitHub returned an invalid pull request page cursor.");
                        after = cursor;
                    }
                    await saveProgress(repo, "prs", {
                        counts, prMarkers, scanned, total, complete, cursor: after, watermark, cutoff,
                        fetchedAt: new Date(now()).toISOString(),
                    });
                    if (!after || now() - started >= budgetMs) break;
                }
                return { counts, prMarkers, scanned, total, complete, cursor: after, watermark, cutoff, fetchedAt: new Date(now()).toISOString() };
            });
        },
    };
}
