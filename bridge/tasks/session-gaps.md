# session-gaps: HANDOFF known gaps 1, 2 and 4

Bridge, TypeScript. Read `tasks/_wave4-common.md` first.

## Goal
Close three wire differences from `HANDOFF.md` "Known gaps" so Daisy Bloom sees what a real OpenCode server would send. The recordings in `contract/capture/` and the official source (`~/dev/refs/anomalyco_opencode`, `packages/core`, `packages/protocol`) are the reference; cite the file you matched in a comment.

1. **`time.busy` kept after settle.** `GET /api/session/{id}` (and the session objects in events and lists) must keep `time.busy` and add `time.idle` once a run settles, as OpenCode does (`docs/parity.md` 1, difference 2). Remove the matching allowance from `DELIBERATE_DIFFERENCES` in `src/contract.test.ts`.
2. **Projects on a cold bridge.** `GET /api/project` is `[]` until a location resolves because `ProjectRegistry` (`src/local/projects.ts`) is in memory. Persist projects the way OpenCode does (find how and where it stores them; keep the bridge's file under the bridge's own state directory, honoring `XDG_STATE_HOME`/`RUNE_DIRS_ROOT` isolation), so a restarted bridge lists the projects it knew.
3. **Edit tool row and reasoning duration.** The `edit` tool row in Daisy Bloom shows no file name; find which field Daisy Bloom reads (`crates/session-view`, `crates/opencode-kit`) and fill it in the translation (`src/translate/**`). Reasoning duration after reload is estimated: use real timestamps from Pi's session file if they exist, otherwise document why it stays estimated in `docs/translation.md`.

## You own
`src/routes/session.ts`, `src/translate/session-*.ts`, `src/local/projects.ts`, their tests, `docs/translation.md`, and the session-object parts of `src/runtime.ts`. `events-replay` and `pool-limits` also touch `src/runtime.ts`: keep your edits there to the session object.

## Ports
Direct mode, port `4311`, `RUNE_DIRS_ROOT=/tmp/daisy-bloom-session-gaps`, `PI_CODING_AGENT_SESSION_DIR=/tmp/daisy-bloom-session-gaps/pi-sessions`. Use the prebuilt Daisy Bloom; do not rebuild.

## Done when
- Tests cover each of the three behaviours; `bun test` (with the contract replay) passes.
- A snapshot you looked at shows an `edit` tool row with its file name, from a real turn.
- A restarted bridge returns the earlier project from `GET /api/project` before any location request.
