# about: a Daisy Bloom About page

Repo root, Rust. Read `tasks/_wave4-common.md` and `tasks/_wave5-common.md` (worktree `~/dev/daisy-bloom-wt/about`, never push `pi`, never kill processes you did not start).

## Goal
Settings › About still shows OpenCode's animated wordmark, the Anomaly brush and upstream's credits (`features/settings/src/pages/about.rs` and what it draws). Make it Daisy Bloom's About page:
- The native pi mark (`crates/opencode-ui/src/pi_mark.rs`, brand colours) with "Daisy Bloom" in place of the OpenCode wordmark and brush.
- Version as today; description "Daisy Bloom, the open source coding agent" (already renamed by brand-strings).
- Links: repository `https://github.com/pau-aran/pi-rune`, Pi (`https://pi.dev`).
- Credits that stay honest: built on OpenCode (Rune) by Anomaly (`anomalyco/opencode-rune`, MIT), Rune, and Pi (`earendil-works/pi`, MIT); keep the trademark notice that OpenCode is a trademark of Anomaly. Drop upstream's contributor list and "© Anomaly" as our copyright line.

## Constraint
Smallest diff in upstream files: prefer one fork-owned file (e.g. `features/settings/src/pages/pi_about.rs`) with the page, and a few lines in `about.rs`/its registration to use it. New strings: hard-coded English is fine in our file if the repo allows it; otherwise add i18n keys the way the repo requires (`scripts/tables-check.sh`). Count upstream lines.

## Ports
Bridge on `4325`, `RUNE_DIRS_ROOT=/tmp/daisy-bloom-about`, `XDG_STATE_HOME=/tmp/daisy-bloom-about/state` for the bridge.

## Done when
Snapshots you looked at of Settings › About in light and dark; `scripts/guardrails.sh` passes; `cargo clippy -p opencode-feature-settings -p opencode-desktop --no-default-features --features knobs -- -D warnings` reports nothing in your files. Report upstream lines changed.
