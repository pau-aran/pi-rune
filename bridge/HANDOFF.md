# Handoff

State on 2026-12-01. Read with `PLAN.md` (architecture: sections 2, 7, 10) and `AGENTS.md` (rules).

## Where everything is

| What | Where | Branch with all work |
|---|---|---|
| This repository | `pau-aran/daisy-bloom` (public), a fork of `anomalyco/opencode-rune` | `pi` (the only branch; upstream is the `upstream` remote, fetching `dev` only) |
| Daisy Bloom app | repository root (`apps/`, `crates/`, `features/`, `plugins/`, ...) | |
| Bridge | `bridge/` (run `bun` commands from there) | |
| OpenCode source | `~/dev/refs/anomalyco_opencode` (checked out at `d39473afce`, deps installed) | reference only |

In `bridge/`, `bun run typecheck` and `bun test` (46 tests, including the contract replay) pass. Paths in the bridge's docs are relative to `bridge/` unless they start with `../`.

**Upstream sync:** `pi` includes upstream `dev` up to `301cf1be`. Upstream targets OpenCode `c31dca429a`; the vendored contract is synced to it (`contract/OPENCODE_REV`). The recordings in `contract/capture/` were made at `d39473afce`. Runbook: `docs/parity.md`.

## What works

Checked live in Daisy Bloom against the bridge:

- **Sessions** (`src/runtime.ts`, `src/routes/session.ts`, `src/translate/**`, `docs/translation.md`): list, create, rename, delete; a prompt streams text, reasoning and tool calls (`read`, `bash`, `edit` render); stop; reopening after a bridge restart shows the same transcript and message ids. Sessions are shared with the `pi` CLI (`pi --session <id>` opens a Daisy Bloom session). One shared Pi pool; SIGINT/SIGTERM closes the pool, watchers and terminals.
- **Declined features** (`src/routes/declined.ts`, `contract/boot-requests.md`): every boot and session-open request has a deliberate answer: Code Mode off, empty integrations/plugins/usage, `501` for automations/jobs/client MCP, `rpc.not_found` for browser RPCs (skips Daisy Bloom's 10 s plugin poll).
- **Extension UI** (`src/translate/extension-ui.ts`, `src/routes/form.ts`): Pi's `select`, `confirm`, `input`, `editor` become Daisy Bloom forms; answers and dismissals reach Pi; `notify` becomes `tui.toast.show`, drawn by `../plugins/pi-toast/`. `setStatus` and `set_editor_text` are dropped.
- **Extension seam** (`src/translate/extension-events.ts`, `docs/extensions.md`): `setWidget`, `setTitle` and custom messages are forwarded as `pi.widget`, `pi.title`, `pi.message`; `../plugins/pi-widget/` draws widgets at the window's foot.
- **Catalog, workspace, sidecar contract** as before: providers, models, effort, commands, skills; files, git, worktrees, terminals.
- **Daisy Bloom changes** (the only edits outside `bridge/`): the daisy mark (`apps/desktop/src/shell/view/daisy_mark.rs`); `OPENCODE_DESKTOP_SIDECAR_COMMAND` in `apps/desktop/src/workspace/servers/sidecar/cli.rs` (overrides the sidecar command in packaged builds too; double quotes group an argument, backslashes literal; upstream PR candidate); the plugins `plugins/pi-toast/` and `plugins/pi-widget/`.
- **Parity** (`docs/parity.md`, `tools/parity/`): the same prompt in `pi` and through the bridge gives structurally identical session JSONL. Time to first token is the same within noise; SSE adds ~0.3 ms.

## Wave 4 (2026-12-01)

Merged into `pi`: `pool-limits` (`DAISY_BLOOM_MAX_PROCESSES`, `DAISY_BLOOM_IDLE_MS`; default 4 processes, 5 min idle; measurements in `docs/pi-layer.md`), `events-replay` (`pi.widget`/`pi.title` state replayed after `server.connected`), `session-gaps` (`time.busy` kept, projects persisted in `<state>/daisy-bloom/projects.sqlite`, edit rows show file names), `sidecar-quoting` (double quotes group arguments, backslashes literal), `rebrand` (Daisy Bloom, app ID `dev.pauaran.daisy-bloom`, data dir `daisy-bloom`, updater disabled, README), the bridge half of `windows` (Pi `.cmd` shim unwrapping, ConPTY teardown, 30 s Pi startup; 46/46 bridge tests pass on Windows Bun 1.4.5), and upstream `dev` with the contract synced to OpenCode `e2ffc9ea76` (blob endpoints only; no event changes).

## Wave 5 (2026-12-01)

Merged: `brand-strings` (OpenCode renamed to Daisy Bloom / Pi at build time in `crates/opencode-i18n/brand*.rs` and plugin catalogs; locale files untouched), `logo` (native pi mark in `crates/opencode-ui/src/pi_mark.rs`, icons from `apps/desktop/assets/icon/pi_art.py`, dark tile chosen), `prune` (Automations, egg, MCPs as optional Cargo features, off in our build; survey in `docs/prune.md`), `prune-plugins` (`plugins/daisy-bloom-skip.txt`), `bridge-robust` (WAL projects db, git capped at 8 with 30 s timeout, sessions created under Daisy Bloom's ID, create-request model applied, prompts queue for a free Pi). Decision: keep the browser pane.

## Wave 6 (2026-12-01)

Merged: `providers` (Connect dialog and Settings › Providers list Pi's providers; API keys saved and removed through `pi auth login --api-key` / `logout`; catalog refreshes live; Settings › Models switches control the picker; account/OAuth sign-in answers `501`, so use `pi auth login <provider>` in a terminal), `win-identity` (install files `daisy-bloom.exe`/`daisy-bloom.dll`/`daisy-bloom-setup.exe`, no OpenCode CLI, publisher pau-aran, icon cache refreshed; stale-logo steps under Windows notes), `bridge-bin` (`bun run --cwd bridge compile` builds `daisy-bloom-bridge`; Daisy Bloom starts it from beside its exe with no env var), `side-tabs-default` (fresh profiles open with side tabs). Not run on Windows yet: see `tasks/win-identity.md` and the unit's checklist.

## Wave 7 (2026-12-01)

Merged: upstream `dev` to `301cf1be`; `fixes` (Ctrl+L stays with a focused terminal; Context panel `borderSides` error fixed in `plugins/context/tab.luau`, upstream issue text in the unit report; contract at OpenCode `c31dca429a`, no API change; Linux installs as `daisy-bloom`, `scripts/install-local.sh`), `subsessions` (child sessions with `parentID`, per-session status, `daisy-bloom session ...` CLI, `skills/daisy-bloom/SKILL.md` loaded into Daisy Bloom's Pi processes, `plugins/pi-sessions/` opens tabs), `sidebar-tree` (children nested and foldable under parents in side tabs and Recent, with state and worktree; children open as their own tabs; `shell/view/sidebar/subsessions.rs`), `pi-config` (Pi's projects from session history, Pi's scoped models shown by default, first launch opens the latest Pi project), `pi-packages` (Popular providers and OpenCode Zen/Go removed; Settings › Pi packages installs, removes and discovers packages through `pi install/remove`; audit in `docs/providers.md`).

Open: `cargo clippy -- -D warnings` stops on two upstream diagnostics (`features/settings/src/lib.rs:273`, `crates/session-view/src/timeline/mod.rs:720`); out-of-scope Pi models are hidden through `time.released: 1` (`src/catalog/map.ts`); extension providers cannot log in from the app because `pi auth login` does not load extensions (use Pi's `/login`); browser engine for local builds (`NotPublished` from Anomaly's feed) is being handled separately.

## MCP catalog (2026-12-04, `feat/mcp-catalog-bridge`)

The bridge hosts a built-in MCP catalog: Snowflake, BigQuery, Databricks (`src/mcp/`, research and choices in `docs/mcp-catalog.md`).

- **Servers and seam.** `GET /api/mcp` always lists `snowflake`, `bigquery`, `databricks`, with integration IDs `mcp-*`. A server with no credential is `needs_auth` ("in the catalog"). After connecting it is `connected` / `pending` / `disabled` / `failed`, or `needs_auth` with a message when only a new sign-in helps.
- **Integrations.** `/api/integration` lists the three with `metadata.source: "mcp"` (hidden from the provider Connect list). Their methods are Snowflake OAuth (`snowflake-oauth`, form `url`) + key (form `url`), BigQuery external (`gcloud`, form `project`), and Databricks OAuth (`databricks-oauth`, form `host`) + key (form `host`). OAuth runs as attempts with `mode: "auto"`, `paste: true`, a loopback redirect, and `complete` accepting the pasted redirect URL or a code. A connect saves the credential only if the server answers; otherwise it answers `400` with the server's reason. The credential connection's `id` is the integration ID and its `label` is the account host, project or workspace host. `DELETE /api/credential/mcp-*` disconnects. `POST /api/experimental/mcp/{server}/connect|disconnect` is the switch.
- **Lifecycle.** One SDK client (`@modelcontextprotocol/sdk`, Streamable HTTP) per server, opened lazily (status list, tool sync, call) and closed on switch-off, disconnect and shutdown. Per-server machine in `src/mcp/machine.ts`; OAuth attempt machine in `src/mcp/oauth.ts`. Tokens refresh before expiry and on a 401, one refresh at a time. BigQuery asks `gcloud auth application-default print-access-token`.
- **Credentials.** `<config>/daisy-bloom/mcp-credentials.json` (`XDG_CONFIG_HOME`, `~/Library/Application Support`, `%APPDATA%`), mode 0600, never Pi's `auth.json`.
- **Tools in Pi.** `src/mcp/extension.ts` (passed with `--extension` like the browser tools; `DAISY_BLOOM_MCP_TOKEN`) registers `snowflake_*`, `bigquery_*`, `databricks_*` under a namespace per server. It re-syncs before each run (retrying failed servers) and each turn, so toggles apply without restarting Pi. Results are text tool output. The longest row list is cut to 100 rows and text to 30,000 characters, with a note. Auth failures come back as tool errors that say to reconnect in Settings › Extensions › MCPs. Each namespace gets two prompt guidelines (read-only unless asked, LIMIT, summarise).
- **Events.** `mcp.status.changed { server }` on every status change; `integration.updated` and `credential.updated { integrationID, credentialID }` on connect and disconnect.
- **Dev stand-in.** `bun run tools/mcp-stand-in.ts 4192` serves Streamable HTTP MCP with auto-approving OAuth, the PAT `dev-pat` and a scripted model at `/v1/chat/completions`. `DAISY_BLOOM_MCP_DEV_ORIGIN=http://127.0.0.1:4192` sends every catalog server there. Only a bridge run from source honours it; a compiled bridge ignores it.
- **Not verified against the real services** (no accounts). Open questions: whether Snowflake's MCP endpoint accepts `LOCAL_APPLICATION` tokens, and whether Databricks accepts the `databricks-cli` client from a third-party app. PAT methods are the fallback for both (`docs/mcp-catalog.md`).
- **Pi 1.7+ has its own MCP support** (`pi.registerMcpServer`, `mcp.json`). The catalog stays bridge-hosted so one client serves every Pi process, the app gets status and switches, and credentials stay out of Pi.

## Known gaps

1. **Clippy**: ~300 pre-existing upstream diagnostics; fixes on branch `upstream-clippy`, not merged (merge cost). Decide: merge, offer upstream, or ignore.
2. Reasoning duration after reload stays estimated (`docs/translation.md`).
3. Real-Pi tests are slow with the user's own Pi extensions; run them with an isolated `PI_CODING_AGENT_DIR`.
4. About page still shows OpenCode's wordmark and credits; the web build (`apps/web`) still reads unrenamed locale files.
5. Deleting a session whose prompt is queued returns 409; interrupt first.
6. Embedded-plugins (packaged) build with the skip list is not checked yet.
7. On `main` (`dacdd5f1`), `bun test` fails 2 tests that predate the MCP catalog: the contract replay (`GET/POST /api/session` `agent` and `model.variant` shape) and `catalog routes` (an extra `/skill` command).

## Next

1. Browser pane: serve `experimental.browser/*` so Pi can drive it (optional).
2. Decide on the clippy branch.

## Things to know

- **Daisy Bloom binary.** `../target/dev-fast/opencode-desktop`, built from the repository root: `export PATH="$HOME/.cargo/bin:$PATH"`, then `cargo build --profile dev-fast -p opencode-desktop --no-default-features --features knobs,mcp`.
- **Standalone bridge binary.** Build with `bun run --cwd bridge compile [-- --target <bun-target> --outfile <path>]` (defaults to `bridge/dist/daisy-bloom-bridge[.exe]`, baking `OPENCODE_RUNE_VERSION` or the git rev for `--version`). Daisy Bloom prefers `daisy-bloom-bridge[.exe]` beside the executable (macOS: `Contents/Resources`, Linux packages: `/usr/share/opencode-rune`) before `opencode-cli`, after `OPENCODE_DESKTOP_SIDECAR_COMMAND`.
- **WSL build.** Ubuntu here lacks the `libxkbcommon` dev symlink: `export LIBRARY_PATH=$HOME/dev/daisy-bloom-bin/lib` (symlinks to the runtime `.so.0`), or `sudo apt install libxkbcommon-dev`. Agents use `GIT_CONFIG_GLOBAL=~/.config/daisy-bloom/gitconfig` (pau-aran via `gh`), never the global work config.
- **Windows build and run.**
  - This machine: checkout `%USERPROFILE%\dev\daisy-bloom-win` (branch `main`, fetch only), target `%USERPROFILE%\dev\daisy-bloom-win-target`, launcher `daisy-bloom.ps1` there, Start menu "Daisy Bloom". WSL: `~/dev/daisy-bloom-bin/daisy-bloom` via `daisy-bloom-app.sh`, Start menu "Daisy Bloom (WSL)".
  - Prerequisites: Visual Studio C++ Build Tools + Windows SDK, `rustup` (installs the pinned `rust-toolchain.toml` MSVC toolchain), Bun `>= 1.4.5` (for `Bun.Terminal`/ConPTY), and `npm install -g @earendil-works/pi-coding-agent` (`$env:APPDATA\npm` and `$env:USERPROFILE\.bun\bin` on `PATH`). Run Windows commands from a Windows working directory, never `\\wsl.localhost`.
  - Build: from a native Windows checkout with its own `$env:CARGO_TARGET_DIR`, run `cargo build --profile dev-fast -p opencode-desktop --no-default-features --features knobs,mcp` (produces `<target>\dev-fast\opencode-desktop.exe`) and `(cd bridge; bun install; bun run typecheck; bun test)`.
  - Run as managed sidecar (ephemeral port, recommended): set `$env:XDG_STATE_HOME = "$env:LOCALAPPDATA\daisy-bloom\state"` (keeps `service.json` and `projects.sqlite` apart from official OpenCode) and `$env:OPENCODE_DESKTOP_SIDECAR_COMMAND = '"<path>\bun.exe" run "<checkout>\bridge\src\index.ts"'` (double quotes group arguments; backslashes stay literal), then launch `opencode-desktop.exe --live`. For isolated mode (fixed port `3084`), also set `$env:OPENCODE_DESKTOP_ISOLATED_SERVER = "1"` and `$env:RUNE_DIRS_ROOT = "$env:TEMP\daisy-bloom-windows"` (note that WSL shares `localhost` port `3084`).
  - Install (setup): `pwsh apps/installer/scripts/package.ps1 -Out <folder>` with `OPENCODE_RUNE_VERSION` and `OPENCODE_RUNE_BUILD_CHANNEL=dev` gives `Daisy-Bloom-<version>-windows-<arch>-setup.exe`. It installs `%LOCALAPPDATA%\Programs\Daisy Bloom\daisy-bloom.exe` (+ `daisy-bloom.dll`, and `daisy-bloom-bridge.exe` once `bridge/scripts/compile.ts` exists; no `opencode-cli`), a Start menu `Daisy Bloom.lnk` carrying the AppUserModelID `dev.pauaran.daisy-bloom`, and the Apps & features entry (publisher `pau-aran`). Installing over an older install (with `opencode-desktop.exe`) replaces the folder and moves a taskbar pin named `Daisy Bloom` to `daisy-bloom.exe`. The dev launcher's Start menu entry is also called "Daisy Bloom" and the setup overwrites it: rename the launcher's to "Daisy Bloom (dev)" first.
  - Old OpenCode logo on the taskbar: Explorer caches an exe's icon by its path, and `opencode-desktop.exe` (the setup's old name, and the dev build's `<target>\dev-fast\opencode-desktop.exe`) was built with the old logo before. The install's new name (`daisy-bloom.exe`) gets a fresh entry. A dev build (AppUserModelID `dev.pauaran.daisy-bloom.dev`, no shortcut carries it) shows its exe's cached icon. To refresh an existing install or dev build: (1) unpin the old taskbar button; (2) run `ie4uinit.exe -show`; (3) if the logo is still old, run `taskkill /f /im explorer.exe`, `del /a /q "%LOCALAPPDATA%\IconCache.db" "%LOCALAPPDATA%\Microsoft\Windows\Explorer\iconcache_*.db"`, `start explorer.exe` (in `cmd`); (4) start Daisy Bloom from the Start menu and pin the running window again.
  - Run direct: `bun run src\index.ts serve --hostname 127.0.0.1 --port 4316` in `bridge\`, then `opencode-desktop.exe --live --server http://127.0.0.1:4316` (or windowless `--realtime --script <file> --snap <png> --harness-writes` with `RUNE_DIRS_ROOT`).
- **Running Daisy Bloom against the bridge.** Direct: `bun run src/index.ts serve --port 4310`, then Daisy Bloom with `--live --server http://127.0.0.1:4310`. As a managed sidecar: the launch block in `tasks/core.md`, or `OPENCODE_DESKTOP_SIDECAR_COMMAND` in a packaged build. Always set `RUNE_DIRS_ROOT`.
- **Scripted, windowless Daisy Bloom runs.** `--realtime --script <file> --snap <png> --harness-writes`; examples in `tools/scenarios/`.
- **Message ids.** Live Pi events carry no entry ids; the bridge binds them at settlement in a `.rune-ids.json` file beside the session file.
- **History.** The bridge was developed in a separate private repository, kept as `pau-aran/daisy-bloom-bridge-archive`, and imported here as one commit.
- **Branches.** One branch, `pi`. Unit branches and worktrees are deleted after merging. Scratch data is under `/tmp/daisy-bloom-*`.

## How the work was run

One Herdr tab, git worktree (`~/dev/daisy-bloom-wt/<unit>`) and branch per unit; each agent got its `tasks/<unit>.md` brief and pushed its own branch; the orchestrator reviewed and merged.

| Model (through Pi, medium) | Units |
|---|---|
| `openai/gpt-6.2-sol` | `core`, `pi`, `session`, `extension-ui`, `providers` (wave 6); not used from wave 7 on (user preference) |
| `pi-claude-cli/claude-opus-5-5` | `oracle`, `logo`, `sidecar`, `seam`, `win-identity`, `fixes`, `sidebar-tree`, `pi-config` |
| `antigravity-acp/gemini-4-neon` | `workspace`, `catalog`, `declined`, `parity`, `bridge-bin`, `subsessions`, `pi-packages` |
