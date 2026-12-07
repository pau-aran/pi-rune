# Wave 4: shared rules

Wave 3 is merged. Read `HANDOFF.md` (including "Known gaps"), `AGENTS.md` and your brief. Wave 2 and 3 rules (`tasks/_wave2-common.md`, `tasks/_wave3-common.md`) still apply except where this file differs.

## Where you work

- Your worktree is `~/dev/daisy-bloom-wt/<unit>` on branch `<unit>`, made from `pi`. Run `bun install` in `bridge/` once before bridge work.
- Commit in small work units and `git push -u origin <unit>` after each. The orchestrator merges into `pi`; never push `pi`.
- **Git identity is fixed by the environment** (`GIT_CONFIG_GLOBAL`). Do not change git config, credential helpers or remotes, and do not set `user.*` on the command line.
- OpenCode source (reference only): `~/dev/refs/anomalyco_opencode` at `e9eccb881c`, the rev Daisy Bloom targets.

## Building Daisy Bloom (Linux, in WSL)

- `CARGO_TARGET_DIR` is shared (`~/dev/daisy-bloom-target`) so dependencies compile once; cargo serialises builds on it, so a build may wait on another unit's (`Blocking waiting for file lock`). Do not change `CARGO_TARGET_DIR` or `CARGO_BUILD_JOBS`.
- Because the output path is shared, copy the binary right after your build and run only your copy:
  ```sh
  export PATH="$HOME/.cargo/bin:$PATH"
  cargo build --profile dev-fast -p opencode-desktop --no-default-features --features knobs \
    && cp "$CARGO_TARGET_DIR/dev-fast/opencode-desktop" /tmp/daisy-bloom-<unit>/opencode-desktop
  ```
- Units that do not change Rust use the prebuilt `~/dev/daisy-bloom-bin/opencode-desktop-pi` (built from `pi` at the start of this wave). Do not rebuild for bridge-only work.

## Running Daisy Bloom

- The machine is Windows with WSL2; Daisy Bloom windows open on the Windows desktop through WSLg. `hyprctl` and `grim` do not exist.
- Prefer windowless runs: `--realtime --script <file> --snap <png> --harness-writes`, plus `--tree` (examples in `bridge/tools/scenarios/`). Look at every PNG you cite.
- Always set `RUNE_DIRS_ROOT=/tmp/daisy-bloom-<unit>`. Use only your brief's ports. Close every window, bridge and Pi process you start.
- Memory is tight (15 GB shared by all units): keep at most one Daisy Bloom and one bridge running, and stop them as soon as you have your evidence.

## Done

`bun run typecheck` and `bun test` pass in `bridge/` (bridge units); `scripts/guardrails.sh` passes (units that touch files outside `bridge/`); the brief's criteria are met; the branch is pushed. Then report: commits, what you verified and how, what you could not verify, and anything you need from another unit.
