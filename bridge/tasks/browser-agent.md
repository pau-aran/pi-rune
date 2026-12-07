# browser-agent: Pi drives Daisy Bloom's built-in browser pane

## Rules (this wave)

- Read `AGENTS.md` (repo root), `bridge/AGENTS.md`, `bridge/PLAN.md` (sections 2 and 7, including 7.6 Browser), `bridge/HANDOFF.md`, `bridge/contract/boot-requests.md`, then this brief.
- Machine: WSL2 (Ubuntu) with WSLg. Windows and macOS are checked only by reading code.
- Worktree `~/dev/stack/daisy-bloom-wt/browser-agent`, branch `browser-agent`, made from `origin/main`. Commit one work unit at a time and `git push -u origin browser-agent` after each. Never push `main` or `pi`, and don't change git config.
- `export CARGO_TARGET_DIR=$HOME/dev/stack/daisy-bloom/target` (shared with another agent). Build Daisy Bloom as a debug or `dev-fast` build so `OPENCODE_BROWSER_ENGINE_BIN` works; copy your binary to `/tmp/daisy-bloom-browser-agent/` right after building.
- Never touch `~/dev/daisy-bloom-bin/`, the user's real profile, or `~/.pi/agent` settings or credentials. App runs use `RUNE_DIRS_ROOT=/tmp/daisy-bloom-browser-agent`, `XDG_STATE_HOME=/tmp/daisy-bloom-browser-agent/state`, and `PI_CODING_AGENT_SESSION_DIR=/tmp/daisy-bloom-browser-agent/pi-sessions`. Bridge port `4321` in direct mode (`--server http://127.0.0.1:4321`). Close every window and process you start; kill only PIDs you started.
- Pi stays unmodified. The bridge's boundary rules apply: work inside `bridge/`; leave files outside it unchanged unless the brief's goal can't be met otherwise (then the smallest change, a "Daisy Bloom:" comment, and a line in your report).
- Explicit state machines (root `AGENTS.md`): the per-session browser attachment and its command queue are one discriminated union plus one `step` function returning effects; timers and long-poll completions arrive as events.
- Bridge done means `bun run typecheck` and `bun test` pass in `bridge/`. Before the final push also run `scripts/guardrails.sh`.

## Goal

In OpenCode, the server offers the agent browser tools and the desktop app executes them in its visible pane through the `experimental.browser` RPCs (v4). Daisy Bloom already has the whole desktop side: `apps/desktop/src/surfaces/browser/rpc/**` (attach, the command long poll, ~15 command executors in `rpc/exec/`), `crates/opencode-kit/src/client/browser_rpc/**` (wire types, `http.rs`, the attach `machine.rs`). The bridge answers every `experimental.browser/*` call with `rpc.not_found` (`src/routes/declined.ts`), so Pi can't use the pane. Make it work.

## Build

1. **Learn the protocol from the app and from upstream.** The app is what you must satisfy: read the calls it makes (`state`, `attach`, `command`, `result`, and any others in `http.rs`), the capability probe (`rpc/suppression.rs`, `rpc/session.rs`), and the plugin-list check (`AttachEffect::ListPlugins`, `rpc/workers.rs`). Then read upstream's server side and its tools at the pinned rev (`bridge/contract/OPENCODE_REV`, repo `anomalyco/opencode`; start at `packages/gui-plugins/src/browser/` and search for the browser tool definitions). Upstream's tool names, parameter schemas, action JSON and result handling are the reference: match them.
2. **Bridge endpoints.** Serve the `experimental.browser` RPCs the app uses for a local server. The bridge is local, so skip the remote tunnel (`tunnel.ticket`, `/api/experimental/browser/tunnel`) and keep those declined in a way the app accepts (check `rpc/tunnel.rs` and `grant_remote_navigation`: local sidecar sessions don't use it). Update `contract/boot-requests.md` and the declined tests for what changed.
3. **Pi extension.** A Pi extension shipped in `bridge/` (look at how `src/catalog/store.ts` passes `--extension`, and how sessions spawn Pi in `src/pi/`) that registers the browser tools. Each tool call goes to the bridge (the extension runs inside the Pi process the bridge spawned; pick the IPC and justify it: for example an HTTP call to the bridge on loopback with a per-process token), which queues the command for that session's attached pane, waits for the app's `result`, and returns it to Pi. Screenshots come back as image content.
4. **Availability.** Match upstream: the tools are offered only while the session has an attached pane. If Pi can't change a session's tool set at run time, keep them registered and return a clear "open a browser tab in Daisy Bloom first" error when nothing is attached; say which you did.

## Engine

Another unit (`browser-engine-source`) is making the engine build from source. Don't wait for it: build the engine yourself if you need it before they report (`crates/browser-pane/README.md`: `cargo build --locked --release --manifest-path apps/browser-engine/Cargo.toml`, then run a debug Daisy Bloom with `OPENCODE_BROWSER_ENGINE_BIN=<that binary>`). Bridge work and its tests need no engine.

## Done when

- `bun run typecheck` and `bun test` pass; tests cover the state machine's transitions and each endpoint, including a command that times out and an app that detaches mid-command.
- Live: in Daisy Bloom against the bridge, with a browser tab open in a session, you ask Pi to open a URL, read the page, click a link and take a screenshot, and it does, visibly in the pane. Screenshots you looked at are named in the report (live window via WSLg, or the app's `--snap`).
- Without an open pane, the agent gets the clear error (or no tools), and the app shows no error toast.
- Branch pushed after each work unit. Final report: commits, what you verified and how, what you couldn't verify, files changed outside `bridge/` with line counts, and anything you need from the `browser-engine-source` unit.
