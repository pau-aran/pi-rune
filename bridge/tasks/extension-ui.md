# extension-ui: Pi extension dialogs become Daisy Bloom forms

Read `tasks/_wave3-common.md` first.

## Goal
A Pi extension that asks the user something (`select`, `confirm`, `input`, `editor`) shows a Daisy Bloom form in the session; the answer goes back to Pi and the turn continues. `notify` shows a Daisy Bloom toast. `setStatus` shows somewhere a user sees it, or is documented as dropped.

## You own
`src/translate/extension-ui.ts` (new), `src/routes/form.ts` (new), their tests, and the extension-UI rows of `docs/translation.md`. In `src/runtime.ts` and `src/routes/session.ts`, only the lines that route `extension_ui_request` to your code and replace the empty `session/{id}/form` read.

## Build
1. Read how Daisy Bloom receives and answers a form: the `form.*` events and routes in `contract/opencode-openapi.json`, and Daisy Bloom's form UI (`../crates/opencode-kit/src`, `../apps/desktop/src`, `../features`). The capture has no form; the schema and Daisy Bloom's code are the contract.
2. An explicit state machine per pending dialog: created, answered, cancelled (Daisy Bloom dismisses it, the session is interrupted, or the Pi process exits). Every path sends Pi exactly one `extension_ui_response`.
3. `GET /api/session/{id}/form` lists pending forms, so a reopened session still shows them.
4. `setWidget`, `setTitle` and `set_editor_text` are not yours: the `seam` unit forwards them. Leave a single dispatch point in your file that hands them to a function `seam` can fill.

## Ports
Direct mode, port `4312`, `RUNE_DIRS_ROOT=/tmp/daisy-bloom-extension-ui`.

## Done when
- Screenshots you looked at show a `select` and a `confirm` form in Daisy Bloom, and the turn continuing with the answer; and a `notify` toast.
- Dismissing a form cancels the dialog in Pi (Pi's log or the turn shows it).
- Tests cover the state machine with recorded Pi requests.
- `bun run typecheck` and `bun test` pass; the branch is pushed.
