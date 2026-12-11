import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { ARCHITECTURE_PATH, architectureDocument, startArchitectureServer } from "./architecture.mjs";

function fixture(t) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "harness-map-architecture-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

function put(root, html = "<!doctype html><h1>Architecture</h1>") {
    const path = join(root, ARCHITECTURE_PATH);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, html);
    return path;
}

test("discovers only the conventional human document, including a newly added file", (t) => {
    const root = fixture(t);
    writeFileSync(join(root, "architecture.html"), "<h1>Not the convention</h1>");
    assert.equal(architectureDocument(root), null);
    put(root);
    assert.deepEqual(architectureDocument(root), { path: ARCHITECTURE_PATH });
});

test("rejects a directory or a document symlink outside the checkout", (t) => {
    const root = fixture(t), outside = fixture(t);
    const path = join(root, ARCHITECTURE_PATH);
    mkdirSync(path, { recursive: true });
    assert.throws(() => architectureDocument(root), /must be an HTML file/);
    rmSync(path, { recursive: true });
    symlinkSync(put(outside), path);
    assert.throws(() => architectureDocument(root), /must stay inside/);
});

test("serves only the guide, with isolation and fresh content on reload", async (t) => {
    const root = fixture(t);
    put(root);
    writeFileSync(join(root, "private.txt"), "not served");
    const viewer = await startArchitectureServer(root);
    t.after(() => viewer.close());
    const wrapper = await fetch(viewer.url);
    assert.equal(wrapper.status, 200);
    assert.match(await wrapper.text(), /<iframe[^>]+sandbox=""/);
    assert.match(wrapper.headers.get("content-security-policy"), /frame-src 'self'/);
    const response = await fetch(`${viewer.url}document`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "<!doctype html><h1>Architecture</h1>");
    assert.match(response.headers.get("content-security-policy"), /default-src 'none'/);
    assert.match(response.headers.get("content-security-policy"), /; sandbox$/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    put(root, "<h1>Updated</h1>");
    assert.equal(await (await fetch(`${viewer.url}document`)).text(), "<h1>Updated</h1>");
    assert.equal((await fetch(`${viewer.url}private.txt`)).status, 404);
    assert.equal((await fetch(`${viewer.url}document?path=private.txt`)).status, 200);
    assert.equal((await fetch(`${viewer.url}document`, { method: "POST" })).status, 404);
    const foreignHost = await new Promise((resolve, reject) => {
        const req = request(viewer.url, { headers: { Host: "foreign.example" } }, (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode));
        });
        req.on("error", reject);
        req.end();
    });
    assert.equal(foreignHost, 403);
    rmSync(join(root, ARCHITECTURE_PATH));
    const missing = await fetch(`${viewer.url}document`);
    assert.equal(missing.status, 404);
    assert.match(await missing.text(), /no longer in this checkout/);
});

test("rechecks file containment after opening the canvas", async (t) => {
    const root = fixture(t), outside = fixture(t);
    const path = put(root);
    const viewer = await startArchitectureServer(root);
    t.after(() => viewer.close());
    rmSync(path);
    symlinkSync(put(outside, "<h1>Outside content</h1>"), path);
    const response = await fetch(`${viewer.url}document`);
    assert.equal(response.status, 500);
    assert.doesNotMatch(await response.text(), /Outside content/);
});
