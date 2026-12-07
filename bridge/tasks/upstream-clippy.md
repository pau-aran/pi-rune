# upstream-clippy: sync upstream, then HANDOFF known gap 7

Repo root. Follow the root `AGENTS.md` and `tasks/_wave4-common.md`.

## 1. Upstream sync
Follow "Syncing upstream" in `docs/parity.md` (and the older note in `HANDOFF.md`): `git fetch upstream dev`, merge `upstream/dev` into your branch (merge, never rebase), rebuild, run `scripts/guardrails.sh`. Then read the new OpenCode rev from `docs/upstream-sync/ledger.md`; if it changed, replace `bridge/contract/opencode-openapi.json` with that rev's `packages/protocol/openapi.json` (fetch it from `https://github.com/anomalyco/opencode` at that rev; `~/dev/refs/anomalyco_opencode` is pinned at `e9eccb881c`, do not move it) and update `bridge/contract/OPENCODE_REV`, then `bun run gen:api`, `bun run typecheck`, `bun test` in `bridge/`. Fix bridge breakage the contract change causes; list every endpoint, event or schema that changed. Push as soon as the merge builds.

Conflicts: our own edits outside `bridge/` are only `apps/desktop/src/shell/view/pi_mark.rs`, `apps/desktop/src/workspace/servers/sidecar/cli.rs`, the new-session page wiring for the mark, and `plugins/pi-toast/`, `plugins/pi-widget/`. Keep upstream's code and re-apply ours on top.

## 2. Clippy
`scripts/clippy.sh` fails on lints that pre-date our work (Rust 1.99.1 turns workspace warn lints into errors). After the sync, run it again. If upstream already fixed them, you are done. Otherwise fix what is left with the smallest diff that upstream would take (each changed line is a future merge conflict): prefer the fix upstream used elsewhere for the same lint; do not blanket-`allow` lints. List every file you touched and why.

## Build
Per `tasks/_wave4-common.md`; copy to `/tmp/daisy-bloom-upstream-clippy/`. Clippy shares the target dir and its lock, so expect waits. Launch once in direct mode against a bridge on port `4315` with `RUNE_DIRS_ROOT=/tmp/daisy-bloom-upstream-clippy` and look at a snapshot of the new-session page (pi mark, pickers filled).

## Done when
- The merge commit and any fixes are pushed; `scripts/guardrails.sh` and `scripts/clippy.sh` pass; bridge `typecheck` and `test` pass.
- Report: upstream range merged, OpenCode rev, contract changes, clippy fixes.
