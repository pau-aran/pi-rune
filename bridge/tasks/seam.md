# seam: Pi extension events reach a Daisy Bloom Luau plugin

Read `tasks/_wave3-common.md` first. This is `PLAN.md` Phase 3: prove the seam end to end, not a product feature.

## Goal
A Pi extension calls `setWidget`; the bridge forwards it as a `pi.widget` event on `/api/event`; a minimal built-in Luau plugin in Daisy Bloom renders the widget's lines in the session. Pi `CustomMessage` entries (keyed by `customType`) are forwarded the same way as `pi.message`.

## You own
`src/translate/extension-events.ts` (new), its test, `docs/extensions.md` (new: the `pi.*` event contract), and one new plugin folder under `../plugins/` (for example `../plugins/pi-widget/`). In `src/runtime.ts`, only the lines that call your code. `extension-ui` owns `extension_ui_request` dialogs and leaves a dispatch point for `setWidget`, `setTitle` and `set_editor_text`; until it merges, add your own call and the orchestrator merges the two.

## Build
1. Bridge: `EventBus.publishExtension` exists. Define each event's `data` shape in `docs/extensions.md`: `pi.widget` `{sessionID, key, lines | null, placement}`, `pi.title`, `pi.message` `{sessionID, customType, content, details}`. Generic passthrough only, no domain logic.
2. Daisy Bloom: find how a Luau plugin receives server events (`../plugins/opencode.d.luau`, `../crates/opencode-plugin-spec`, existing plugins). Follow the root `AGENTS.md` (`--!strict`, hot reload in debug builds, `scripts/guardrails.sh`). If no plugin API can receive an arbitrary server event, stop and report the smallest Daisy Bloom change that would allow it; do not edit Rust without asking.
3. The plugin draws only the widget lines; no state beyond the latest widget per key.

## Ports
Direct mode, port `4313`, `RUNE_DIRS_ROOT=/tmp/daisy-bloom-seam`. Debug builds load `../plugins/` from disk, so the shared binary sees your plugin with `--plugin-dir` pointing at your worktree's `plugins/`.

## Done when
- A screenshot you looked at shows the widget from a test extension rendered by your plugin in a Daisy Bloom session.
- `docs/extensions.md` documents every `pi.*` event.
- A test covers the event translation; `bun run typecheck`, `bun test` and `../scripts/guardrails.sh` pass; the branch is pushed.
