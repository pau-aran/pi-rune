# prune-plugins: skip dead built-in plugins

Repo root. Read `tasks/_wave5-common.md` and `docs/prune.md` (recommendation 1). The user approved it.

## Goal
Daisy Bloom does not load the built-in Luau plugins that are dead with the bridge: `goal`, `usage`, `pairing`, `ssh`, `wsl`, `btw`, `sources`, `microsoft-office`, `updater` (re-check each against `docs/prune.md` and drop any you find is used). Settings › Pairing must disappear and the "no service Office" startup error must stop.

## Mechanism
A list file we own (for example `plugins/daisy-bloom-skip.txt`, or a Rust const in a new fork-owned file) read where built-in plugins are discovered (`apps/desktop/src/plugin_host/runtime/sources.rs`), about 2 upstream lines. Packaged builds embed plugins through `apps/desktop/build.rs`: skip them there too if that is cheap, otherwise report it. Do not delete plugin folders.

## Ports
Direct mode bridge on `4323`, `RUNE_DIRS_ROOT=/tmp/daisy-bloom-prune-plugins`, `XDG_STATE_HOME=/tmp/daisy-bloom-prune-plugins/state` for the bridge.

## Done when
- `--tree`/snapshots you looked at: Settings has no Pairing page; the startup log has no `microsoft-office` error; a session still works.
- `scripts/guardrails.sh` passes (it checks built-in plugins). Report upstream lines changed.
