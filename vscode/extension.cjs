const { randomBytes } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const vscode = require("vscode");

async function workspaceFolder() {
    const folders = (vscode.workspace.workspaceFolders || []).filter(({ uri }) => uri.scheme === "file");
    if (!folders.length) throw new Error("Open a local folder first.");
    if (folders.length === 1) return folders[0];
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    const active = activeUri && vscode.workspace.getWorkspaceFolder(activeUri);
    if (active?.uri.scheme === "file") return active;
    const selected = await vscode.window.showQuickPick(
        folders.map((folder) => ({ label: folder.name, description: folder.uri.fsPath, folder })),
        { placeHolder: "Choose a workspace folder to map" },
    );
    return selected?.folder;
}

function createOpen(context) {
    const panels = new Map();
    const architecturePanels = new Map();

    function openArchitecture(path, architectureHtml) {
        const existing = architecturePanels.get(path);
        if (existing) {
            existing.webview.html = architectureHtml(path);
            existing.reveal(vscode.ViewColumn.Beside);
            return;
        }
        const panel = vscode.window.createWebviewPanel("harnessMapArchitecture", "Architecture", vscode.ViewColumn.Beside, {
            enableScripts: false,
            localResourceRoots: [],
        });
        architecturePanels.set(path, panel);
        panel.onDidDispose(() => architecturePanels.delete(path));
        panel.webview.html = architectureHtml(path);
    }

    async function open() {
        if (!vscode.workspace.isTrusted) throw new Error("Trust this workspace before opening Harness Map.");
        const folder = await workspaceFolder();
        if (!folder) return;
        const key = folder.uri.toString();
        if (panels.has(key)) {
            panels.get(key).reveal();
            return;
        }
        const { createHarnessHost, webviewHtml, architectureHtml } = await import("./host.mjs");
        const html = await readFile(context.asAbsolutePath("ui.html"), "utf8");
        if (panels.has(key)) {
            panels.get(key).reveal();
            return;
        }
        const panel = vscode.window.createWebviewPanel("harnessMap", `Harness Map: ${folder.name}`, vscode.ViewColumn.Active, {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [],
        });
        panels.set(key, panel);
        let host;
        const post = (message) => {
            if (panels.get(key) === panel) void panel.webview.postMessage(message);
        };
        const messages = panel.webview.onDidReceiveMessage(async (message) => {
            if (message?.type === "ready") {
                if (host) host.publish();
                else {
                    try {
                        host = createHarnessHost(folder.uri.fsPath, { post });
                    } catch (error) {
                        post({ type: "failure", error: error.message });
                    }
                }
                return;
            }
            if (message?.type !== "request" || !host || !Number.isSafeInteger(message.requestId) ||
                typeof message.path !== "string" || !["GET", "POST"].includes(message.method)) return;
            let reply = await host.request(message.path, message.method);
            try {
                if (reply.open) {
                    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(reply.open));
                    await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: true });
                }
                if (reply.architecture) openArchitecture(reply.architecture, architectureHtml);
            } catch (error) {
                reply = { status: 500, body: `Could not open it in VS Code: ${error.message}` };
            }
            post({ type: "response", requestId: message.requestId, status: reply.status, body: reply.body, contentType: reply.contentType });
        });
        panel.onDidDispose(() => {
            messages.dispose();
            host?.dispose();
            panels.delete(key);
        });
        panel.webview.html = webviewHtml(html, randomBytes(16).toString("hex"));
    }

    context.subscriptions.push(
        vscode.workspace.onDidChangeWorkspaceFolders(({ removed }) => {
            for (const folder of removed) panels.get(folder.uri.toString())?.dispose();
        }),
        { dispose: () => { for (const panel of [...panels.values(), ...architecturePanels.values()]) panel.dispose(); } },
    );
    return open;
}

function activate(context) {
    let open;
    const openCommand = async () => {
        try {
            open ??= createOpen(context);
            await open();
        } catch (error) {
            void vscode.window.showErrorMessage(`Harness Map: ${error.message}`);
        }
    };
    context.subscriptions.push(vscode.commands.registerCommand("harnessMap.open", openCommand));

    if (vscode.workspace.getConfiguration("harnessMap").get("openOnStartup") &&
        vscode.workspace.isTrusted &&
        vscode.workspace.workspaceFolders?.some(({ uri }) => uri.scheme === "file")) {
        void openCommand();
    }
}

module.exports = { activate };
