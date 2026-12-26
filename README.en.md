# OpenZCode

**A single-binary, dual-form coding agent MVP** — one Electron executable: launched as a GUI it is the desktop App; loaded with `ELECTRON_RUN_AS_NODE=1`, the same `openzcode.cjs` becomes the terminal CLI. The desktop App is essentially a GUI frontend for the CLI, driving the engine over stdio JSON-RPC (`app-server --stdio`).

English | [简体中文](README.md)

[![CI](https://github.com/uzengo91/openzcode/actions/workflows/ci.yml/badge.svg)](https://github.com/uzengo91/openzcode/actions/workflows/ci.yml)
[![Release](https://github.com/uzengo91/openzcode/actions/workflows/release.yml/badge.svg)](https://github.com/uzengo91/openzcode/actions/workflows/release.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

> The architecture mirrors a reverse-engineering write-up of ZCode (desktop + CLI), focusing on its three most instructive designs:
> ① App↔CLI decoupling via stdio JSON-RPC (GUI and engine are independently usable);
> ② session-continuity double-write (structured SQLite + raw rollout JSONL, replayable and auditable);
> ③ dual-track permissions (engine-side permission management + approval events surfaced to the App).
>
> **Direction A (2026-12-22)**: retired the vendored Rust kernel and sidecar glue in favor of a **unified TS/Node single kernel with layered isolation** (`packages/shared` → `packages/cli` → `packages/host` → `packages/server` / `packages/channels` / `packages/ui` / `packages/app`, all aligned at `0.6.0` under a single root npm workspace). See [docs/architecture.md](docs/architecture.md).

## Quick Start

```bash
git clone https://github.com/uzengo91/openzcode.git
cd openzcode
npm install                 # single root workspace install (includes packages/ui)
npm run build:cli           # bundle the single-file CLI: packages/cli/dist/openzcode.cjs
npm start                   # launch the desktop App

# Build and start the Web ADE workbench
npm run build:ui
./bin/openzcode --web --workspace .   # or npm run dev:web
./bin/openzcode --channels --help     # Bot remote channels bridge

# Configure a model provider (via CLI, or in the App/Web ⚙ settings)
node packages/cli/dist/openzcode.cjs provider add \
  --name my-llm --base-url https://your.host/v1 \
  --api-key <KEY> --model <MODEL> --protocol openai --set-default
node packages/cli/dist/openzcode.cjs provider test
```

Or grab `openzcode-v*-bundle.zip` from [Releases](https://github.com/uzengo91/openzcode/releases):

```bash
unzip openzcode-v*-bundle.zip && cd openzcode
./bin/openzcode --version          # CLI (OpenZCode 0.6.0, node or electron-as-node)
./bin/openzcode --web --workspace . # standalone Web ADE server (includes server/ + ui/dist/)
./bin/openzcode --channels --help  # Bot remote channels bridge (includes channels/)
cd app && npm install && npx electron .   # desktop App
```

## Run Forms (same kernel · unified `0.6.0`)

| Form | Command | Notes |
|---|---|---|
| Interactive TUI | `openzcode` | readline terminal session, `/help` for commands (incl. `/goal`) |
| One-shot | `openzcode -p "task" --yolo [-C dir]` | non-interactive, prints the result |
| App-Server | `openzcode app-server --stdio` | JSON-RPC 2.0 over stdio, driven by the App / Server |
| Web / Remote ADE | `openzcode --web [--workspace dir] [--port N] [--host H] [--open\|--no-open] [--allowed-workspaces dirs\|*] [--allow-remote]` | `@openzcode/server` HTTP + WebSocket gateway + `@openzcode/ui` workbench |
| Bot Channels | `openzcode --channels [options]` | `@openzcode/channels` WebSocket bridge (Telegram / Feishu / WeChat) |
| Desktop App | `npm start` | Electron thin shell (legacy UI retired; loads `packages/ui/dist/index.html`) |

## Process Topology (isomorphic to ZCode)

```
user ── GUI / Web ── Electron main (openzcode-app) or @openzcode/server (openzcode --web)
                       └── @openzcode/host (WorkspaceProcessPool + TerminalManager + IPlatformService)
                             └── openzcode.cjs app-server --stdio  (process title: openzcode-app-server)
                                   ├── agent loop + GoalRunner + FileCheckpoint + sandbox.js
                                   ├── model API (OpenAI / Anthropic compatible, HTTPS SSE)
                                   └── storage: SQLite (node:sqlite, WAL) + rollout/*.jsonl
```

## Features (`0.6.0` / Phase 2–4)

- **Agent loop & cross-session isolation**: system-prompt injection (auto-loads AGENTS.md/CLAUDE.md) → streaming request → tool calls → results fed back → multi-turn iteration; pending interactions are strictly isolated per session, and workspace state streams over conflated `sessions-index:<wsKey>` and `workspace-config:<wsKey>` topics
- **GoalRunner, FileCheckpoint & native sandbox**: `/goal` autonomous loops, local content-addressed snapshots/rewind (`checkpoint/list`, `checkpoint/rewound`), and OS-native command sandboxing (`bwrap` / `sandbox-exec` / `restricted` fallback via `sandbox/status`)
- **Built-in & remote terminals + workspaces**: `TerminalManager` (`node-pty` optional, `child_process.spawn` fallback) and `packages/host/src/remote/` SSH/WSL/Docker adapters (argv-only, `quotePosixArg`, `fs/list -print0` with `realpath`/`readlink --`, piped remote terminals, `workspaceIdentity` isolation)
- **Web gateway & unified React ADE UI**: zero-dep `@openzcode/server` (`--open`/`--no-open`, default-restricted `--allowed-workspaces`, default-off `--allow-remote`, cross-workspace & conflated topic isolation) + `@openzcode/ui` in the single root npm workspace and `package-lock.json`
- **Bot Channels (`@openzcode/channels`)**: zero-dep Telegram / Feishu / WeChat Webhook adapter via `openzcode --channels` connecting over `web-remote-replayable` WebSocket, pairing codes (SHA-256 + TTL + rate limit + `timingSafeEqual`), atomic `0600` bindings persistence
- **10 built-in tools**: `bash`, `read_file`, `write_file`, `edit_file` (str_replace semantics), `list_dir`, `glob`, `grep` (ripgrep preferred), `todo_write`, `web_fetch`, `skill`
- **Permission model**: in `ask` mode, dangerous ops (bash/write/edit) emit a `permission_request` event → GUI approval card (allow / always-for-this-session / deny) or TUI y/n/a; `full` (legacy `yolo`) allows everything; non-interactive runs without `--yolo` deny dangerous ops
- **Storage double-write**: `~/.openzcode/db.sqlite` (session/message/todo/model_usage/tool_usage/permission, WAL) + `rollout/<sessId>.jsonl`; automatic JSON fallback where `node:sqlite` is unavailable
- **Model access**: provider registry (openai/anthropic protocols, multiple providers, default switching, connection test, keys stored 0600 and masked in echo)
- **Desktop App**: session sidebar (persisted & restored), streaming rendering, tool cards, approval cards, token usage, todo panel, settings panel (providers/MCP/skills/channels/update check), workspace switching (keep-warm pool), engine crash auto-restart
- **CLI TUI**: streaming output, tool lines, permission prompts, slash commands (/new /sessions /resume /provider /skills /mcp /plugins /commands /goal /reload /quit)

## MCP Servers (stdio + Streamable HTTP)

Tools are exposed to the model under the `mcp__<server>__<tool>` namespace and appear in the tool table automatically; crashed servers are restarted and the call retried once.

Three config scopes (project > user > plugin on name conflict):

```jsonc
// ~/.openzcode/mcp.json (user) or <workspace>/.mcp.json (project)
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] },
    "deepwiki":   { "url": "https://mcp.deepwiki.com/mcp", "headers": { "authorization": "Bearer xxx" } },
    "careful":    { "command": "./run.sh", "danger": true }   // danger: true → approval required in ask mode
  }
}
```

- GUI: ⚙ Settings → MCP Servers → add / disable / reload; CLI: `openzcode mcp list|tools|call <server> <tool> [json]`
- Transports: stdio (subprocess, JSON-RPC over newline-delimited frames) and Streamable HTTP (POST + `Mcp-Session-Id`, SSE or JSON responses)

## Skills

A `SKILL.md` (YAML frontmatter: `name` + `description`) lives in any of: `~/.openzcode/skills/<name>/`, `<workspace>/.openzcode/skills/<name>/`, or a plugin's `skills/`. Names + descriptions are injected into the system prompt; when a task matches, the model calls the `skill` tool to load the full instructions. Example: [`examples/skills/repo-conventions`](examples/skills/repo-conventions/SKILL.md).

## Plugins & Custom Commands

A plugin = a directory under `~/.openzcode/plugins/<name>/` (or project `.openzcode/plugins/`) that can contribute `skills/` + `commands/` + `mcp.json` at once. Full example: [`examples/plugins/demo-plugin`](examples/plugins/demo-plugin).

```bash
openzcode plugin install ./my-plugin    # installs (copies to user scope)
openzcode plugin list | remove <name>
```

Custom slash commands: `~/.openzcode/commands/<name>.md` (or project/plugin `commands/`), frontmatter `description`, body is a prompt template where `$ARGUMENTS`/`$1` are substituted with what you type. Example: [`examples/commands/translate.md`](examples/commands/translate.md). Works in both TUI and GUI via `/name args`.

## Data Layout (`~/.openzcode/`)

```
config.json             providers + permissionMode (0600)
db.sqlite (| db.json)   structured sessions/messages/usage/permissions
rollout/<sessId>.jsonl  raw model-IO records
workspace/default       default working directory
```

## Testing

```bash
npm run test:ci          # LLM-free smoke: RPC/config/session/storage/robustness (what CI runs)
npm run test:e2e         # real-LLM E2E: requires env OPENZCODE_TEST_API_KEY
npm run test:artifact    # artifact integration test: built artifact does REAL read/write on THIS repo, then asserts
npm run package          # build the release zip
```

- `test:e2e` and `test:artifact` need a real model service: set `OPENZCODE_TEST_API_KEY` (optionally `OPENZCODE_TEST_BASE_URL`, `OPENZCODE_TEST_MODEL`), or configure a default provider in `~/.openzcode/config.json`. Keys never enter the repository.
- `test:artifact` is the final acceptance gate: it drives the agent with the **built artifact** (`OPENZCODE_BUNDLE` may point at the openzcode.cjs extracted from a release zip) using **this repository** as the workspace — the model must read real source files (`packages/cli/src/version.js`, `README.md`, `packages/app/package.json`) and write extracted facts into `.oz-itest/` (gitignored); assertions compare the bytes on disk against ground truth parsed from the repo itself.

- [Architecture · Direction A unified TS/Node single kernel & three-layer isolation](docs/architecture.md)
- [Roadmap · Gap analysis vs ZCode and the roadmap](ROADMAP.md)
- [Roadmap V2 · Direction A unified TS/Node single-kernel evolution](ROADMAP-V2.md)
- [PLAN-M0M1M2 · Archived (superseded by Direction A)](PLAN-M0M1M2.md)

## Computer Use & Browser Control

**Computer use** (zero native dependencies; per-platform backends; dangerous ops require approval):
`computer_screenshot` (returned to the model as an image), `computer_click` (left/right/double), `computer_type`, `computer_key` (`cmd+c`/`ctrl+shift+t`/`Return`…), `computer_scroll`.

| OS | Screenshot | Mouse/Keyboard |
|---|---|---|
| macOS | `screencapture` | osascript (keys/left click); [cliclick](https://github.com/BlueM/cliclick) adds right/double click |
| Windows | PowerShell + GDI+ | PowerShell SendInput/SendKeys (full support) |
| Linux | gnome-screenshot / scrot / import | xdotool (X11) |

**Browser control** (playwright-core, optional dep; reuses installed Chrome/Edge — no browser downloads):
`browser_open` / `browser_navigate` / `browser_snapshot` (ARIA snapshot with `[ref=eN]` refs) / `browser_click` / `browser_type` / `browser_evaluate` / `browser_screenshot` / `browser_close`.
Snapshot refs are the single source of truth for clicking/typing. Screenshots are fed back to the model as images. Set `OPENZCODE_BROWSER_HEADLESS=0` for a visible browser.
If no browser is found you get a clear install hint (`npm i playwright-core` + Chrome/Edge, or `npx playwright install chromium`).

## Automations (scheduled tasks)

The engine hosts a scheduler (30s tick by default). Automations persist in SQLite; when due, the engine opens a new session and runs the prompt unattended with the configured permission mode, recording every run.

```bash
# CLI
openzcode automation create --name "Daily brief" --prompt "Summarize workspace changes" --cron "0 9 * * 1-5"
openzcode automation create --name "Check builds" --prompt "Check CI" --every 30 --unit minute --max-runs 10
openzcode automation create --name "Reminder" --prompt "Drink water" --delay-minutes 60   # one-shot
openzcode automation list|runs|run|enable|disable|delete
# TUI: /automations (run|del|on|off <id>)
```

- In chat, just ask the model — it has `CronCreate / CronList / CronUpdate / CronDelete` tools
- Three schedule kinds: `cron` (5-field, local timezone), `every` (interval loop 1-200 minute/hour/day), `once` (delay minutes); `maxRuns` auto-completes after N runs
- No double-fire: optimistic claim on `nextRunAt` (one trigger even with multiple processes sharing the SQLite db)
- GUI: sidebar "⏰ Automations" — list/create/pause/run-now/delete/history

## Plugin Marketplace

A marketplace = a `marketplace.json` index + plugin packages. The official source is this repo's `marketplace/marketplace.json` (raw.githubusercontent); add any URL or local-directory source. Install = download zip → verify sha256 (when provided) → unpack into the user plugin dir → hot reload.

```bash
openzcode marketplace list                # browse plugins across sources
openzcode marketplace install commit-helper
openzcode marketplace add my-src /path/to/dir   # or an https URL
# TUI: /plugins ; GUI: sidebar "▦ Marketplace" — cards, one-click install, add sources
```

Installers prefer the index's `localPath` (works in-repo/offline) and otherwise download the `url` archive. Release CI zips every `marketplace/plugins/*` dir and attaches them to the Release.

## RPC Surface (app-server)

`initialize`, `server/info`, `config/get|setProvider|removeProvider|setDefaultProvider|setOptions|testProvider`,
`session/create|list|get|messages|todos|send|stop|approve|delete`,
`mcp/list|reload|toggle|call|userConfig|saveUserConfig`, `skills/list`, `commands/list|expand`, `plugin/list|install|remove`,
`automation/create|list|get|update|delete|toggle|runs|runNow`, `marketplace/list|install|addSource|removeSource`;
event notification `session/event` (`turn_started` / `text_delta` / `message` / `tool_start` / `tool_end` / `permission_request` / `permission_resolved` / `todo_updated` / `skill_loaded` / `usage` / `session_updated` / `turn_done`), `mcp/status`, `automation/status`.

## CI / Release

- **CI** (`.github/workflows/ci.yml`, GitHub Actions v7/v8): push/PR → root workspace install (skips Electron binary) → build bundle → LLM-free smoke test + `test:unit` / `app` / `ui` tests (`ui` job runs root `npm ci` cached on root `package-lock.json`) → (optional, when `OPENZCODE_TEST_API_KEY` is configured) real-LLM E2E → upload artifacts (`checkout@v7`, `setup-node@v7`, `upload-artifact@v7`).
- **Release** (`.github/workflows/release.yml`): pushing a `v*` tag → root `npm ci` (skips Electron binary) → build `packages/ui/dist` and verify `index.html` → build Node single-kernel bundle → desktop dry-run → LLM-free smoke test → package `openzcode-v*-bundle.zip` (with `openzcode.cjs`, `shared/`, `host/`, `server/`, `channels/`, `ui/dist/`, `bin/`, excluding `app/renderer/`, `test/`, `node_modules/`) and marketplace plugin zips → optional signed desktop installers (when `vars.ENABLE_DESKTOP_SIGNING == 'true'`, using real Electron binary and aggregated via `download-artifact@v8`) → create GitHub Release with artifacts.

## Gap vs. full ZCode (intentional cuts)

Beyond the backbone, this repo implements an MCP client, skills, plugins and custom commands. Still not included (extension points reserved): subagents, computer-use / browser-use brokers (UDS+token), scheduler (cron automations), telemetry (OpenTelemetry), local CA MITM proxy, session compact/fork, checkpoints, remote plugin marketplace.

## License

[Apache-2.0](LICENSE)
