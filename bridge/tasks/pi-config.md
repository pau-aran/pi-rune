# pi-config: an existing Pi setup is Daisy Bloom's setup from the first start

Bridge (TypeScript), plus Rust only if unavoidable. Read `tasks/_wave7-common.md` first.

## Goal
A user who already uses Pi opens Daisy Bloom for the first time and finds their setup: no onboarding that asks for what Pi already knows, their default model and thinking level selected, their scoped models (`enabledModels` in Pi `settings.json`) as the visible models, their projects (folders that have Pi sessions, `~/.pi/agent/sessions/--<path>--/`) in the sidebar/Home with their Pi sessions, and Pi's theme preference (dark/light) if Pi has one. Later edits in Pi keep flowing in; Daisy Bloom never writes Pi's files.

## Build
1. **Audit** a fresh profile against the user's real Pi (read-only): `RUNE_DIRS_ROOT=/tmp/daisy-bloom-pi-config` + bridge with the user's real `~/.pi/agent` **read-only** (do not prompt, log in or change settings with it; for anything that writes, copy it to `/tmp/daisy-bloom-pi-config/pi-agent` first). List every first-run screen, empty list, or default that ignores Pi. Write it in `bridge/docs/pi-config.md`.
2. **Projects**: the bridge's project list includes folders from Pi's session history (existing ones only), most recent first, so Home and the sidebar show them with their sessions.
3. **Models**: decide with evidence how `enabledModels` maps onto Daisy Bloom's model visibility (Daisy Bloom stores visibility per model in its prefs; the bridge can mark models, or the defaults can come from the server). The unit `providers` chose not to apply it; revisit for first start only, without fighting later Daisy Bloom toggles.
4. **Anything else** the audit finds that is cheap (theme, default project, first-run dialogs that Pi makes moot). Fork-owned files first; any Rust change minimal with "Daisy Bloom:" comments.

## You own
`bridge/src/catalog/map.ts`, `bridge/src/catalog/store.ts`, the bridge's project listing code (find it; coordinate in your report if it is in `src/runtime.ts`, owned by `subsessions`: make the smallest change there), `bridge/docs/pi-config.md`, Rust only for first-run defaults.

## Ports
Bridge `4344`.

## Done when
Snapshots you looked at of a fresh profile against (a copy of) the user's Pi config: Home with Pi's projects and sessions, the picker on Pi's default model with Pi's scoped models visible. Tests for the mapping. Commit each step and push.
