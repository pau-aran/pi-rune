# events-replay: HANDOFF known gap 5

Bridge (TypeScript) and, if needed, the `pi-widget` Luau plugin. Read `tasks/_wave4-common.md`, `docs/extensions.md` and `tasks/seam.md` first.

## Goal
`pi.*` events are live only: a widget or title set while Daisy Bloom is disconnected (or before Daisy Bloom connects, or after a Daisy Bloom restart) is never shown. Make Daisy Bloom show the current extension state whenever it connects.

- Keep the latest state per key in the bridge (`pi.widget` by session and widget key, cleared when Pi clears it; `pi.title` per session). `pi.message` is a log, not state: decide whether it should be replayed and justify it in `docs/extensions.md`.
- Replay that state on each new `GET /api/event` connection, after `server.connected`, in the shape the live events already use, so `../plugins/pi-widget/` needs no change. If the plugin must change, keep it `--!strict` and minimal.
- Drop a session's state when the session is deleted or its Pi process exits for good (not on idle eviction if Pi would restore the widget; check what Pi does on resume and document it).

## You own
`src/events.ts`, `src/translate/extension-events.ts`, their tests, `docs/extensions.md`, `../plugins/pi-widget/`, and the few lines in `src/runtime.ts` that call into them (`session-gaps` and `pool-limits` also edit that file).

## Ports
Direct mode, port `4313`, `RUNE_DIRS_ROOT=/tmp/daisy-bloom-events-replay`, `PI_CODING_AGENT_SESSION_DIR=/tmp/daisy-bloom-events-replay/pi-sessions`. Debug builds load `../plugins/` from disk with `--plugin-dir` pointing at your worktree's `plugins/`. Use the prebuilt Daisy Bloom; do not rebuild. The test extension lives in your scratch dir, never in the user's Pi config.

## Done when
- Tests cover replay order (after `server.connected`), clearing, and per-session separation.
- A snapshot you looked at shows a widget set *before* Daisy Bloom connected.
- `bun run typecheck` and `bun test` pass.
