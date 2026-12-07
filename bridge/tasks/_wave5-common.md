# Wave 5: shared rules

`tasks/_wave4-common.md` applies (worktree `~/dev/daisy-bloom-wt/<unit>`, branch `<unit>`, shared `CARGO_TARGET_DIR`, `export LIBRARY_PATH=$HOME/dev/daisy-bloom-bin/lib` before cargo, copy your binary to `/tmp/daisy-bloom-<unit>/`, windowless `--snap`/`--tree`/`--script` runs, never change git config, never push `pi`). Additions:

- The user runs the app daily as **Daisy Bloom** (rebrand merged: `README.md`, `dirs.rs`, `boot.rs`, `app_menu.rs`). Read the rebrand commit `2c4a46cb` to see the style of change already made.
- **Merge cost is the main constraint.** Upstream (`anomalyco/opencode-rune`) is merged regularly. Prefer one seam that changes many things over many edits; prefer files we own (new files, `plugins/pi-*`, `bridge/`) over upstream files. Count and report the upstream lines you change.
- Start long Daisy Bloom runs with `setsid` so killing them cannot kill your shell. Never `pkill -f opencode-desktop` or `pkill -f daisy-bloom`: the user's own app is running. Kill only PIDs you started.
- Port 3084 belongs to the user's running app. Use only your brief's port.
