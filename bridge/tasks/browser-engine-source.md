# browser-engine-source: a browser pane that works from a source install, without Anomaly

## Rules (this wave)

- Read `AGENTS.md` (repo root), `ARCHITECTURE.md`, `bridge/AGENTS.md`, `crates/browser-pane/README.md`, then this brief.
- Machine: WSL2 (Ubuntu) with WSLg, so Wayland and XWayland are available. Windows is reachable only by reading code; say what you could not verify.
- Worktree `~/dev/stack/daisy-bloom-wt/browser-engine-source`, branch `browser-engine-source`, made from `origin/main`. Commit one work unit at a time and `git push -u origin browser-engine-source` after each. Never push `main` or `pi`, and don't change git config.
- `export CARGO_TARGET_DIR=$HOME/dev/stack/daisy-bloom/target` for the app (shared with another agent; cargo serialises on its lock). The engine has its own manifest (`apps/browser-engine/Cargo.toml`, outside the workspace).
- Never touch `~/dev/daisy-bloom-bin/`, the user's real profile, or `~/.pi/agent`. Every app run uses `RUNE_DIRS_ROOT=/tmp/daisy-bloom-browser-engine-source` and `XDG_STATE_HOME=/tmp/daisy-bloom-browser-engine-source/state`. Close every window and process you start; kill only PIDs you started.
- Repo rules: no tests in Rust; verify by building and running the app. Smallest diff. Prefer new files and scripts to edits of upstream files; cite "Daisy Bloom:" in a comment at any upstream site you touch.
- Before the final push: `scripts/guardrails.sh`.

## Problem

The pane installs its engine (the CEF sidecar, `apps/browser-engine`) from an index named at build time (`crates/browser-pane/src/source.rs`: `OPENCODE_BROWSER_ENGINE_SOURCE`, `OPENCODE_BROWSER_ENGINE_TRUST`, `OPENCODE_BROWSER_CEF_TRUST`). On Linux the default trust is empty, so a Daisy Bloom build says "this build has no browser engine download for its platform" (`Fault::NotPublished`). Anomaly's index only lists its latest engine, so pinning it breaks again whenever they publish. The user wants the durable fix: we build the engine ourselves from this repo.

A release build accepts a `file:` (or loopback) index with trust `local` when both are set at build time (`source.rs` `is_local`, `Trust::Local`); the installer still checks each archive's size and SHA-256 against the index. Runtime env overrides work only in debug builds.

## Build

1. A script (Linux, `scripts/` or `apps/browser-engine/scripts/`, your call; reuse `package-linux.sh`, don't duplicate it) that builds the engine for this machine's arch and writes the archive(s) and `index.json` into a stable per-user feed folder (for example `${XDG_DATA_HOME:-~/.local/share}/daisy-bloom/browser-engine-feed`; pick and justify). It prints the two env lines to build the app with (`OPENCODE_BROWSER_ENGINE_SOURCE=file:...` and `OPENCODE_BROWSER_ENGINE_TRUST=local`, plus `OPENCODE_BROWSER_CEF_TRUST` if a split layout needs it). Re-running it after an upstream engine change (new `ENGINE_REVISION` or CEF) produces a newer version the app installs beside the old one.
2. Make building the app with that feed easy for a source install: the smallest mechanism that works (for example the script printing the command, or a wrapper used by the existing source-build docs). Don't change `source.rs` defaults unless you must; if you must, say why.
3. Windows: the same flow through `apps/browser-engine/scripts/package-windows.ps1` with `local` trust, written as docs or a small `.ps1`. You can't run it here; keep it short and say so.
4. Docs: the build guide (find the README section on building from source) gets a short "Browser" section. Fix the claim in `bridge/docs/prune.md` that "the local browser pane works" from Anomaly's feed.

## Done when

- From a clean `RUNE_DIRS_ROOT`, a release-profile app (`--profile release-quick` is fine) built with your feed installs the engine from the `file:` index with no network access to `anoma.ly`, and a page opens in the pane (Ctrl+Alt+B, enter a URL). You looked at a screenshot of it (a live-window screenshot under WSLg, or the app's `--snap`), and the report names the PNG path.
- `OPENCODE_BROWSER_ENGINE_TRACE=1` output shows which platform and frame transport the engine used under WSLg; put it in the report.
- Branch pushed after each work unit; final report: commits, what you verified and how, what you could not verify (Windows), upstream lines changed.
- Tell the orchestrator the engine binary path you built, so the `browser-agent` unit can reuse it with `OPENCODE_BROWSER_ENGINE_BIN` in a debug build.
