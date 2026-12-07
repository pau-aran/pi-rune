# sidebar-tree: the left sidebar shows sessions and subsessions like Herdr

Repo root, Rust. Read `tasks/_wave7-common.md` first.

## Goal
In side tabs (now the default), the left sidebar reads like Herdr's: each session row shows its live state (working spinner, blocked/needs-you, done-unseen, idle) and where it runs (project and worktree/branch when not the project root), and child sessions (`Session.Info.parentID`) sit indented under their parent, foldable, with their own state. Clicking a child opens/focuses its tab. A parent with working children shows that at a glance even when folded.

## Today
Read `apps/desktop/src/shell/view/sidebar/` (`grouping.rs` already orders subagents after their parent; `recent.rs` and `pinned_area.rs` filter `parent.is_none()`), `apps/desktop/src/shell/tabs/` (side tab rows, `badges.rs`), and what the official app does for subagent sessions (`~/dev/refs/anomalyco_opencode/packages/app`, search `parentID`). Match official where it has an equivalent; the Herdr-like nesting and state are Daisy Bloom additions: keep them behind one seam with "Daisy Bloom:" comments.

## Build
1. Children under parents in side tabs and the recent list, foldable, fold state remembered per parent (explicit state, see repo `AGENTS.md` "Explicit state machines").
2. Row state and place: reuse the state Daisy Bloom already tracks (busy/permission/form/unseen); show the worktree/branch label using `super::location::worktree_name`.
3. A fixture or story with a parent + children in mixed states so it can be looked at without the bridge (`--fixture`, `apps/desktop/assets/fixture.json`, or a story under `stories/`; stories are app features, not tests).

Unit `subsessions` makes the bridge create real child sessions with `parentID`; you do not depend on it to finish: use the fixture, then if their branch is pushed, try it live.

## You own
`apps/desktop/src/shell/view/sidebar/**`, `apps/desktop/src/shell/tabs/**`, fixture/story files you add, i18n keys you need (`scripts/tables-check.sh`).

## Ports
Bridge `4342` if you run live.

## Done when
Snapshots you looked at (light and dark) of the sidebar with a parent, two children in different states, one in a worktree, folded and unfolded. `scripts/guardrails.sh` and `cargo clippy -p opencode-desktop --no-default-features --features knobs -- -D warnings` clean in your files. Report upstream lines changed. Commit each step and push.
