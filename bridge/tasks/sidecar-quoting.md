# sidecar-quoting: HANDOFF known gap 6

Repo root, Rust. Follow the root `AGENTS.md` (no tests, explicit state machines, guardrails) and `tasks/_wave4-common.md`. Bridge files are not yours.

## Goal
`OPENCODE_DESKTOP_SIDECAR_COMMAND` (`override_command` in `apps/desktop/src/workspace/servers/sidecar/cli.rs`) splits on whitespace, so it cannot hold a path with spaces (`C:\Program Files\...`, `~/My Tools/...`). Windows is the main target, so backslashes in paths must stay literal.

- Support double-quoted arguments (`"C:\Program Files\bun\bun.exe" run ...`). Keep backslashes literal; no other escapes. An unterminated quote makes the variable invalid: say so in the log and fall back exactly as an unset variable does.
- Match the official app if it has an equivalent parser (`~/dev/refs/anomalyco_opencode`, `packages/desktop`); otherwise keep it the smallest generic change, fit for an upstream PR. Update the doc comment.
- Keep the diff to `cli.rs` (and a doc line if the repo documents its env vars).

## Build and look
Build per `tasks/_wave4-common.md` into `/tmp/daisy-bloom-sidecar-quoting/`. Prove it on Linux with the bridge launched through a quoted path that contains a space (for example a symlink to `bun` in `/tmp/daisy-bloom-sidecar-quoting/my tools/`), in isolated mode (`OPENCODE_DESKTOP_ISOLATED_SERVER=1`, port `3084`; check `ss -ltn | grep 3084` first and wait until it is free; the `windows` unit may use it). `RUNE_DIRS_ROOT=/tmp/daisy-bloom-sidecar-quoting`.

## Done when
- A snapshot or screenshot you looked at shows Daisy Bloom connected to a bridge launched through the quoted path.
- `scripts/guardrails.sh` passes and `cargo clippy -p opencode-desktop` reports nothing new in `cli.rs` (the workspace-wide `scripts/clippy.sh` has pre-existing failures owned by `upstream-clippy`).
- One commit with a message fit for an upstream PR, pushed. Report the exact quoting rules.
