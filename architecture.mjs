import { createServer } from "node:http";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

export const ARCHITECTURE_PATH = ".github/architecture/index.html";

export function architectureDocument(root) {
    let path;
    try {
        path = realpathSync(join(root, ARCHITECTURE_PATH));
    } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
    }
    const rel = relative(realpathSync(root), path);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error("The architecture document must stay inside the repository.");
    }
    if (!statSync(path).isFile()) throw new Error(`${ARCHITECTURE_PATH} must be an HTML file.`);
    return { path: ARCHITECTURE_PATH };
}

const viewer = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Repository architecture</title>
<style>
:root { color-scheme: light dark; --status-bar-color: var(--background-color-default, #ffffff); }
body { margin: 0; background: var(--background-color-default, #ffffff); }
iframe { display: block; width: 100%; height: 100vh; height: 100dvh; border: 0; }
</style></head><body>
<iframe src="/document" sandbox="" referrerpolicy="no-referrer" title="Repository architecture"></iframe>
</body></html>`;

export async function startArchitectureServer(root) {
    const server = createServer((req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        if (req.headers.host !== `127.0.0.1:${req.socket.localPort}`) {
            res.writeHead(403);
            res.end("Open this document from its architecture canvas.");
            return;
        }
        const path = new URL(req.url, "http://127.0.0.1").pathname;
        if (req.method !== "GET" || !["/", "/document"].includes(path)) {
            res.writeHead(404);
            res.end("Not found.");
            return;
        }
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        if (path === "/") {
            res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; base-uri 'none'; form-action 'none'");
            res.end(viewer);
            return;
        }
        // Repo HTML is a document, not extension code. Never give it scripts or a bridge.
        res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; sandbox");
        try {
            if (!architectureDocument(root)) {
                res.writeHead(404);
                res.end("The architecture document is no longer in this checkout.");
                return;
            }
            res.end(readFileSync(join(root, ARCHITECTURE_PATH), "utf8"));
        } catch (error) {
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
            res.writeHead(500);
            res.end(`Could not read the architecture document: ${error.message}`);
        }
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    return {
        root,
        server,
        url: `http://127.0.0.1:${server.address().port}/`,
        close: () => new Promise((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
            server.closeAllConnections();
        }),
    };
}
