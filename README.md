# Harness Map

A Copilot canvas that maps a repository's agent tooling and shows which
components Copilot was observed using. The same extension also runs as a
panel in desktop VS Code (see [Try in desktop VS Code](#try-in-desktop-vs-code)).

![Harness Map's Local Harness view showing agents, instructions, skills, and MCP servers in a demo repository.](assets/preview.png)

## Install and open

You'll need the GitHub Copilot app with canvas support. No npm dependencies
are needed.

**Awesome Copilot marketplace (once listed):** Install **Harness Map** from
the Awesome Copilot marketplace, or run
`copilot plugin install harness-map@awesome-copilot`.

**Standalone Git install:** Clone the extension into your user extensions
directory:

```sh
mkdir -p "$HOME/.copilot/extensions"
git clone https://github.com/theomonfort/harness-map.git \
  "$HOME/.copilot/extensions/harness-map"
```

If you set `COPILOT_HOME`, use its `extensions` directory instead. If you
already have a Git or chezmoi install, see [Maintenance](#maintenance).
Enable only one installation at a time. If you switch to the marketplace
plugin, disable the standalone extension and keep its `artifacts` directory.

Restart your Copilot session or reload extensions. In a Copilot session for
the repository you want to inspect, ask Copilot to "Open Harness Map."

## Try in desktop VS Code

VS Code agent sessions run on the same Copilot runtime as the app and write the
same session event log, so Harness Map can follow them from a VS Code panel.
From this checkout, launch a local Extension Development Host, passing the root
of the repository you want to inspect (use `"$PWD"` to try this checkout):

```sh
code --new-window --extensionDevelopmentPath="$PWD" "/path/to/repository"
```

In the new window, trust the folder if you know it, then run **Harness Map:
Open** from the Command Palette. The panel has the same views as the canvas.
It follows the newest Copilot agent session for that repository, preferring
sessions started in VS Code, and switches when a newer one starts. Session,
subagent, Activity, This Turn and Fusion data come from that session's
`events.jsonl` under `$COPILOT_HOME/session-state/`, including VS Code client-side
tool requests. Connector tools logged under a bare name (such as `query-docs`) are
matched to their server through the prefixed name the model requested or the
session's tool baseline. MCP activity can also come from
Fusion tool outcomes when the tool name identifies a server. Fusion outcomes omit
arguments, so they cannot identify a specific instruction file or skill. Fusion
passes that are rolled back never reach the session log, so the Harness Map
extension also registers an `onPreToolUse` hook (it only observes, never blocks a
call). It records each call's `toolCallId`, tool name, session, calling subagent,
the markdown files it reads, its skill name and subagent type, without other
arguments, in
`$COPILOT_HOME/extensions/harness-map/artifacts/calls/<session>.jsonl` (kept 14
days, 2 MB per session). The panel reads that file too. A call reported by both
the hook and the log counts once, matched by its `toolCallId`. This needs the
Harness Map extension loaded in the session and a runtime whose `onPreToolUse`
input includes `toolCallId`. Without a recent session
the panel shows the inventory and "No agent session". **Open in Editor** and
**Architecture** open in VS Code beside the panel. Click **Refresh** after
changing configuration. Fusion shows the model mode recorded in the session log.
It needs VS Code 1.90 or later, no package install, and no local server.

Package a VSIX with `npx --yes @vscode/vsce package`.
Set `harnessMap.openOnStartup` to `true` to open the panel automatically when the workspace starts (off by default).

## What it does

- **Repository link:** The repository name in the header links to the
  repository on GitHub when its `origin` remote is a GitHub URL.
- **Local Harness:** Browse agents, instructions, skills, commands, MCP servers,
  hooks, and extensions. Inventory includes configurations for Copilot,
  Claude Code, Gemini CLI, Codex, Cursor, and Windsurf. Filter by tool or select
  a tile for usage, connections, and the source path. Use **Open in Editor**
  to open a Markdown file from the current checkout in a separate canvas.
  Other files show their path without an inline preview.
- **Cloud Agent Harness:** Check what the Copilot cloud agent gets for this
  repository and what it actually used. See the setup steps file, the
  `copilot` environment's `COPILOT_MCP_*` secret names, and the repo context in
  the checkout. Recent sessions show which MCP servers started (and how many
  tools they exposed), MCP tool calls per server, skills invoked or read, and
  subagent delegations. See [Cloud Agent Harness details](#cloud-agent-harness-details).
- **Repository architecture:** If the mapped checkout has
  `.github/architecture/index.html`, an **Architecture** button opens it in a
  separate, read-only canvas in one click. It is a visual document for people,
  kept separate from agent instructions and usage tracking.
- **Copilot Fusion:** See this session's routing decisions and live progress
  when the runtime reports them. Recorded durations of a minute or longer
  show minutes and seconds in the route details and phase cards.
- **Agentic Workflows:** See workflows defined on the repository's default
  branch, their latest Actions run across all branches, and how many merged PRs
  are attributed to each workflow. Click a workflow name to open its Markdown
  source from the current checkout in Editor, or use **View on GitHub** for the
  default-branch version. This tab requires an installed, authenticated `gh`
  CLI with repository and Actions read access.

## Architecture guide convention

Put a repository's human-focused architecture guide at
`.github/architecture/index.html`. Harness Map detects this exact path in any
mapped repository. This repository includes a guide you can use as an example.
Keep the page self-contained with inline CSS, inline SVG and, if needed, data
images or fonts. It also opens directly in a browser without Harness Map.

The architecture canvas renders repository HTML inside a sandbox. Scripts,
forms, external resources and access to the extension's endpoints are blocked.
It serves only the guide, not arbitrary repository files, and rejects symlinks
that point outside the checkout. Reload the architecture canvas to read saved
changes. If the file is added while Harness Map is open, use its `refresh` action
to discover it.

## Agentic Workflows details

The tab detects workflows by matching `.md` and `.lock.yml` files in
`.github/workflows`. It loads data when opened and uses the repository's `origin`
remote to select the GitHub host, including GitHub Enterprise hosts. Search by
name, ID, or path. Use **Refresh** to fetch new data; run snapshots are cached
for one minute and merged PR counts for five minutes.
Workflows are sorted by attributed merged PR count, highest first, then by name.

Counts come from gh-aw markers in merged PR bodies in this repository, not bot
authors or search results. Both current `gh-aw-workflow-id` and legacy combined
provenance markers are supported. Unmarked PRs and a renamed workflow's former
ID are excluded. Scans are limited to 5,000 PRs or about one minute. Partial
counts are shown as lower bounds, and failed requests show unavailable counts
rather than zero. The tab does not modify workflow runs, PRs, or repository files.
Workflow snapshots and PR attribution are cached per repository under
`$COPILOT_HOME/extensions/harness-map/artifacts/workflows/` (by default,
`~/.copilot/extensions/harness-map/artifacts/workflows/`). Cached data appears
immediately and is reused for one hour, so reopening the tab does not refetch
it. After that it refreshes in the background, and **Refresh** always fetches
fresh data. Interrupted PR scans
resume from their saved cursor, and later refreshes only scan recently updated
merged PRs rather than the full history.

## Cloud Agent Harness details

Sessions come from the 10 most recently updated pull requests authored by the
Copilot cloud agent (`app/copilot-swe-agent`) in this repository. Up to 15 of
their latest sessions are analyzed through the Copilot API that `gh agent-task`
uses, with the `gh` CLI's token. Sessions started on PRs opened by someone else
are not included. Session logs are only available for github.com repositories.

MCP servers for the cloud agent are configured in repository settings, which
the API does not expose. The tab links to those settings and treats a server's
startup in a session as the evidence that it works. Skills count as used when
the agent calls the `skill` tool or reads a `skills/<name>/SKILL.md` file.
"Not observed" only covers the analyzed sessions.

Only parsed names and counts are cached, never raw logs or tokens, under
`$COPILOT_HOME/extensions/harness-map/artifacts/cloud-agent/`. Data is reused
for one hour, finished sessions are not downloaded again, and **Refresh**
always fetches fresh data.

## Local data and tracking limits

The extension starts before the canvas opens so it can observe session events.
You can map another local repository with the canvas `repoPath` input, but live
tracking applies only to the Copilot session's repository. Discovery of other
tools is static and does not track those tools' activity.

Usage history is stored under
`$COPILOT_HOME/extensions/harness-map/artifacts/usage/` (by default,
`~/.copilot/extensions/harness-map/artifacts/usage/`). Runtime data and lock
files are not included in this repository or the chezmoi backup.

Instruction tracking is based on observed prompt contents, supported file-read
events, and matching path-scoped instructions. It may miss instructions passed
in a task or read through a shell. Attribution is best-effort when multiple
subagents run concurrently, and path matches do not prove an instruction was
read.

## Maintenance

For a marketplace install, update the plugin from the Copilot plugin manager.
For a Git install, run `git pull --ff-only` in the installed extension.
If you use the chezmoi setup that tracks this repository's `main` as an
external, refresh it with:

```sh
chezmoi apply --refresh-externals=always "$HOME/.copilot/extensions/harness-map"
```

There is no need to re-add the files to chezmoi. These update methods leave the
local `artifacts` directory in place. Restart the Copilot session or reload
extensions after updating.

Run the tests with `node --test`.

## License

[MIT](LICENSE)
