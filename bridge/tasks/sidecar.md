# sidecar: a configurable sidecar command in packaged builds

Repo root, Rust. Follow the root `AGENTS.md` (no tests, explicit state machines, guardrails). Bridge files are not yours.

## Goal
A packaged (release) Daisy Bloom build can launch the daisy-bloom bridge as its sidecar without `OPENCODE_DESKTOP_CLI_DEV`, which today works only when `debug_assertions` is on (`packaged()` in `apps/desktop/src/workspace/servers/sidecar/cli.rs`).

## Constraint: smallest diff against upstream
Upstream changes daily and is merged regularly. The change must be generic enough to offer upstream as a PR: an environment variable (for example `OPENCODE_DESKTOP_SIDECAR_COMMAND`, a command line split into arguments) honored before the bundled CLI lookup in both `resolve_fast` and `resolve_uncached`, in debug and packaged builds. Read the official app (`~/dev/refs/anomalyco_opencode`, `packages/desktop/src/main/service/`) first; if it has an equivalent, match its name and behaviour and cite it. Keep the version handling of the dev override (`OPENCODE_VERSION`).

## Build and look
```sh
export PATH="$HOME/.cargo/bin:$PATH"
cargo build --profile dev-fast -p opencode-desktop --no-default-features --features knobs
```
`target/` in this worktree is a pre-seeded copy. To prove the packaged path, build once with debug assertions off (for example `CARGO_PROFILE_DEV_FAST_DEBUG_ASSERTIONS=false`) and launch with `RUNE_DIRS_ROOT=/tmp/daisy-bloom-sidecar OPENCODE_DESKTOP_ISOLATED_SERVER=1` and the new variable set to the bridge's launch command (see `bridge/tasks/core.md`). Isolated mode uses the fixed port `3084`, which the `session` agent also uses: check `ss -ltn | grep 3084` first and wait until it is free. Close every window and server you start.

## Done when
- A screenshot you looked at shows the packaged-style build connected to the bridge (new-session page with the pi mark and pickers filled).
- `scripts/guardrails.sh` and `scripts/clippy.sh` pass.
- The diff touches only `cli.rs` (and a doc line if the repo documents its env vars). Commit as one work unit with a message fit for an upstream PR, and push.

Report: the diff stat, the variable's exact semantics, and whether the official app has an equivalent.
