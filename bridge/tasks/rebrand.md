# rebrand: product name, app ID, window title, README

Repo root, Rust and docs. Follow the root `AGENTS.md` and `tasks/_wave4-common.md`. HANDOFF "Next 1".

## Decided by the user
- Product name **Daisy Bloom**. App ID **`dev.pauaran.daisy-bloom`** (and a short form where a platform needs one, e.g. the data-dir name; pick one, use it everywhere, report it).
- Window title shows Daisy Bloom.
- `README.md` describes Daisy Bloom (desktop app + bridge + unmodified `pi`), how to build and run it, and credits upstream (`anomalyco/opencode-rune`, Rune, OpenCode, Pi) with their licenses. Drop upstream's download links and badges that point at anoma.ly builds.

## Constraint: smallest diff against upstream
Every changed line outside `bridge/` is a future merge conflict. Change the few definitions the name and ID come from (start at `APP_ID` in `apps/desktop/src/workspace/system/dirs.rs`, the window title, the app menu, desktop/bundle metadata in `apps/desktop/scripts` and packaging) rather than every string. Leave "OpenCode" wherever it names the protocol or server (`opencode-kit`, "No OpenCode server found", provider names), crate names, i18n locale files, and release/updater code (keep it but make sure a Daisy Bloom build never auto-updates to upstream's builds; report how). Changing the ID moves the data dir away from upstream's: that is wanted; say what moves.

## Build and look
Per `tasks/_wave4-common.md`, into `/tmp/daisy-bloom-rebrand/`. Direct mode against a bridge on port `4317`, `RUNE_DIRS_ROOT=/tmp/daisy-bloom-rebrand`. Look at a snapshot and `--tree` output for the title and menu.

## Done when
- One commit per work unit (name and ID; README), pushed. `scripts/guardrails.sh` passes.
- Report: every file changed outside `bridge/` with line counts, the data-dir change, the updater decision.
