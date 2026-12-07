# session: a prompt typed in Daisy Bloom streams Pi's reply

Read `tasks/_wave2-common.md` first.

## Goal
In Daisy Bloom running against the bridge: sessions list, a new session can be created, a prompt streams Pi's answer with reasoning and tool calls, the turn ends cleanly, stop works, and reopening the session shows the same transcript.

## You own
`src/translate/**`, `src/routes/session.ts`, `src/runtime.ts` (the object holding the pool and event bus that routes share), and their tests.

## Build
1. **Translation, as pure functions** (`src/translate/**`), typed against `src/opencode-api.d.ts` and Pi's types:
   - Pi session summary to `Session.Info`.
   - Pi entries and messages to `Session.Message.Info[]`: user, assistant (text, reasoning, tool with its result folded into the tool's state), compaction, bash execution. Message ids derive from Pi entry ids, so a reload yields the same ids as the live stream.
   - Pi session events to OpenCode events, as a small explicit state machine per session (it must track the current assistant message and content ordinals). Pi's event reference: `docs/json.md` in Pi's docs.
2. **Routes** (`src/routes/session.ts`): session list, create, get, delete, rename, messages, prompt, interrupt, and the active-sessions map. Follow `contract/endpoints.md` for the exact set Daisy Bloom uses in the `session` and `interrupt` scenarios and the numbered event sequence of a turn.
3. **Session creation:** the bridge makes the `ses_...` id (Daisy Bloom sends only the directory) and Daisy Bloom creates a session as soon as a project opens, before any prompt. Pi writes its file only on the first message, so a created-but-unprompted session lives in the bridge until then, without a Pi process.
4. **Session-view reads:** the reads Daisy Bloom fires when a session opens (inbox, permission, form, children; see "Opening a session view") answer with empty lists in the recorded shape.
5. **Tools:** the recordings show OpenCode's Code Mode, where every tool is `execute`. Pi has ordinary tools. Emit Pi's real tool names in `session.tool.*` and confirm in Daisy Bloom that a `read`, a `bash` and an `edit` call each render.
6. **Sessions shared with the CLI:** sessions created by the `pi` CLI have UUID ids. Expose them to Daisy Bloom under an id that satisfies the contract's `ses` prefix and maps back without stored state.
7. **Shared runtime:** build one `PiProcessPool` in `src/runtime.ts` and pass `{ events, pool, resolveSessionCwd }` to `createCatalogRoutes`, so a model switch reaches the Pi process the prompt uses. `resolveSessionCwd` must know created-but-unprompted sessions. Share the `CatalogStore` and call `catalog.invalidate(directory)` when something changes models or commands.
8. **Shutdown:** on SIGINT/SIGTERM the bridge calls `workspace.close()` (watchers, terminals) and `pool.close()`; no Pi process or terminal outlives it.

Not yours: `/api/experimental/*` other than session terminals, `/api/integration`, `/api/plugin` and `/api/rpc/*`. The `declined` unit answers those in parallel.

## Model calls
Routine tests use recorded Pi event fixtures: capture a few real turns once into `src/translate/fixtures/` and replay them. Live verification in Daisy Bloom uses real Pi with the user's default model; keep it to the few turns the criteria need.

## Ports and launch
Sidecar port `3084` (isolated mode), as in `tasks/core.md`, and direct port `4310`, with `RUNE_DIRS_ROOT=/tmp/daisy-bloom-session`. Pass `PI_CODING_AGENT_SESSION_DIR=/tmp/daisy-bloom-session/pi-sessions` to the bridge during tests so the user's real sessions are untouched; one final check lists the real default directory read-only.

## Done when
- Screenshots you looked at show, in Daisy Bloom: a streamed answer containing a tool call and its output; the same session reopened after restarting the bridge with an identical transcript; a stopped turn.
- A fixture test replays a recorded Pi turn through the event translator and checks the output against the turn sequence in `contract/endpoints.md`.
- A session started in Daisy Bloom opens in the `pi` CLI (`pi --session <id>`) with the same history.
- `docs/translation.md` lists every Pi message and event type and what it maps to, including those deliberately dropped.
