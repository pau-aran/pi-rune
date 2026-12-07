# bridge-bin: the install ships the Pi bridge, not OpenCode's CLI

Bridge (TypeScript) + Daisy Bloom sidecar resolution (Rust). Read `tasks/_wave6-common.md` first.

## Problem
A packaged Daisy Bloom has no server of its own: `apps/desktop/src/workspace/servers/sidecar/cli.rs` resolves a bundled `opencode-cli[.exe]` (fetched by `package.ps1`), then the user's OpenCode, and Daisy Bloom only works when the user sets `OPENCODE_DESKTOP_SIDECAR_COMMAND` to `bun run <checkout>/bridge/src/index.ts`. Installs therefore carry an OpenCode binary they never use.

## Build
1. `bridge/scripts/compile.ts` (+ `"compile"` in `bridge/package.json`): `bun build --compile` the bridge into one executable; flags `--target <bun target>` (default host) and `--outfile <path>` (default `dist/daisy-bloom-bridge[.exe]`). It must run `serve` exactly as `bun run src/index.ts serve ...` does (check `src/index.ts` argv handling, `import.meta` paths, the sqlite/WAL and PTY dependencies under `--compile`). Build it for Linux and run it as Daisy Bloom's sidecar to prove it; cross-compile `--target bun-windows-x64` and report size (cannot run it here).
2. Sidecar resolution in `cli.rs`: after `OPENCODE_DESKTOP_SIDECAR_COMMAND`, prefer `daisy-bloom-bridge[.exe]` beside the current exe (in a macOS bundle: `Contents/Resources`), started with the same args Daisy Bloom gives the CLI today (verify the bridge accepts them: `serve --service`, hostname/port, etc.). Remove the bundled `opencode-cli` and official-OpenCode fallbacks only if that is a small, clean diff; otherwise leave them after the bridge and say so. Update the "Pi bridge not found" message.
3. Unit `win-identity` (in parallel) owns `apps/installer/scripts/package.ps1` and calls your script as `bun run --cwd bridge compile -- --target bun-windows-<arch> --outfile <stage>\daisy-bloom-bridge.exe`. Keep that interface. Linux/macOS packaging scripts that fetch `opencode-cli` (`rg -n fetch-cli scripts apps`): switch them to your script too.
4. Document it in `HANDOFF.md` "Things to know" (one short bullet) and `bridge/docs/` if useful.

## You own
`bridge/scripts/**`, `bridge/package.json`, `apps/desktop/src/workspace/servers/sidecar/**`, non-Windows packaging scripts that call `fetch-cli.mjs`. Not `package.ps1` or `crates/win-install` (unit `win-identity`).

## Ports
`RUNE_DIRS_ROOT=/tmp/daisy-bloom-bridge-bin`, `XDG_STATE_HOME=/tmp/daisy-bloom-bridge-bin/state`. Managed sidecar picks an ephemeral port; direct runs use `4332`.

## Done when
A Daisy Bloom build you made, with no `OPENCODE_DESKTOP_SIDECAR_COMMAND`, started from a folder holding `opencode-desktop` + `daisy-bloom-bridge`, opens a session and gets a Pi reply (PNG you looked at). `bun run typecheck`, `bun test`, `scripts/guardrails.sh`, clippy on `opencode-desktop` pass. Commit each step separately and push.
