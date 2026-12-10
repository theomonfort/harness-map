# Harness Map

A user-scoped Copilot canvas that maps a repository's agents, instructions,
skills, MCP servers, hooks, and extensions. It highlights observed activity in
the current session and records earlier usage locally.

Select a tile to see usage, related components, and the last-modified date
for file-backed entries. The Copilot Fusion tab shows this session's routing
decisions and live progress when the runtime reports it.

## Install

The extension requires a Copilot runtime with canvas support. The runtime
provides `@microsoft/copilot-sdk`; no package installation is needed.

On a new machine, authenticate Git with access to this private repository, then:

```sh
mkdir -p "$HOME/.copilot/extensions"
git clone https://github.com/theomonfort/harness-map.git \
  "$HOME/.copilot/extensions/harness-map"
```

Do not clone over an existing installation. Preserve its `artifacts` directory
and review any local changes before updating the source files. Restart the
Copilot session or reload extensions after changing the implementation.

The extension starts eagerly so it can observe session events before the canvas
is opened. An alternate repository can be inspected with the canvas `repoPath`
input, but live tracking applies only to the session's repository.

## Local data and tracking limits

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

The development checkout, installed extension, and chezmoi-managed files are
independent copies. Review differences and preserve local edits before syncing
changes between them; updates do not propagate automatically. Copy only the
six source files, never the `artifacts` directory.

After updating the installed files, add them to chezmoi individually:

```sh
chezmoi add --secrets=error \
  "$HOME/.copilot/extensions/harness-map/extension.mjs" \
  "$HOME/.copilot/extensions/harness-map/fusion.mjs" \
  "$HOME/.copilot/extensions/harness-map/instructions.mjs" \
  "$HOME/.copilot/extensions/harness-map/scan.mjs" \
  "$HOME/.copilot/extensions/harness-map/ui.html" \
  "$HOME/.copilot/extensions/harness-map/usage.mjs"
```
