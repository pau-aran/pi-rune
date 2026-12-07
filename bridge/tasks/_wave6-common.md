# Wave 6: shared rules

Waves 4 and 5 rules (`tasks/_wave4-common.md`, `tasks/_wave5-common.md`) apply, except where this file differs. Read `HANDOFF.md`, `AGENTS.md` (repo root and `bridge/`) and your brief.

## The user's reports

1. Registering model providers and controlling models is very hard; providers and models "don't show in the app".
2. On Windows the taskbar (dock) shows the old OpenCode logo.
3. The Windows install shows an `opencode.exe`-style file instead of Daisy Bloom.

## Machine (changed since wave 5)

- Native Linux (Arch/Omarchy, Hyprland), not WSL. No Windows machine or Windows Rust target is reachable from here: Windows-only code is checked by reading, `cargo check` on Linux for shared code, and `pwsh` only if installed. Say what you could not verify.
- Worktree: `~/dev/daisy-bloom-wt/<unit>`, branch `<unit>`, made from `pi`. Push with `git push -u origin <unit>`. Git identity is already configured; do not change git config.
- `export CARGO_TARGET_DIR=$HOME/dev/daisy-bloom/target` (shared; copy your binary to `/tmp/daisy-bloom-<unit>/` right after building). No `LIBRARY_PATH` needed.
- Prebuilt Daisy Bloom from `pi`: `$HOME/dev/daisy-bloom/target/dev-fast/opencode-desktop` (copy it before use; bridge-only units do not rebuild).
- Daisy Bloom opens real windows on the user's Hyprland desktop. Prefer windowless `--realtime --script <file> --snap <png> --harness-writes` and `--tree`. If you need a live-window screenshot: `grim -g "<x>,<y> <w>x<h>" out.png` from `hyprctl clients -j`. Close everything you start; kill only PIDs you started.
- Pi on `PATH` is the user's real Pi (`~/.pi/agent`). **Never** log in, log out or write `auth.json` / `settings.json` / `models.json` there. For anything that changes credentials or settings, use an isolated `PI_CODING_AGENT_DIR=/tmp/daisy-bloom-<unit>/pi-agent` (Pi's docs: `environment-variables.md`).

## Done

Bridge units: `bun run typecheck` and `bun test` pass in `bridge/`. Units touching files outside `bridge/`: `scripts/guardrails.sh` passes and `cargo clippy` on the crates you changed reports nothing in your files. Brief criteria met, branch pushed after every work unit. Final report: commits, what you verified and how (with PNG paths you looked at), what you could not verify, upstream lines changed, and anything you need from another unit.
