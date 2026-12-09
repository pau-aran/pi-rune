# An existing Pi setup in Daisy Bloom

A person who already uses Pi opens Daisy Bloom for the first time. This page lists what Daisy Bloom takes from their Pi setup, what it does not, and why. Daisy Bloom only reads Pi's files; it never writes `auth.json`, `models.json` or session files (apart from its own `.rune-ids.json` beside a session), and writes `settings.json` only for `enabledModels` (see Models).

## Audit (2026-12-01)

Method: a fresh Daisy Bloom profile (`RUNE_DIRS_ROOT=/tmp/daisy-bloom-pi-config/rune-<run>`, bridge state under the same root) against a copy of the user's `~/.pi/agent` (`PI_CODING_AGENT_DIR=/tmp/daisy-bloom-pi-config/pi-agent`: 82 session folders, `enabledModels` with 9 patterns, `defaultProvider`/`defaultModel`/`defaultThinkingLevel`, a custom theme), Daisy Bloom from `pi` at `6cd11d8c`, windowless `--realtime --script --snap`.

| First-run screen or default | Before | Now |
|---|---|---|
| First window | Desktop's onboarding creates `Documents/Default Project`, adds it and opens a draft there. | The server lists Pi's projects: they become the used projects, most recent first, and the draft opens in the latest one. Without Pi history, the Default Project as before. |
| Home › Projects | Only Default Project. `/api/project` listed Pi folders only after a session list, all with the same activity time (each read bumped it), including deleted folders and the bare repository of `.bare` layouts. | Every existing folder with Pi sessions, ordered by its newest session. |
| Home › sessions | Pi's sessions listed (already worked). | Unchanged. |
| Model in the composer | Pi's default model (`defaultProvider`/`defaultModel`). Already worked through `/api/agent` and `/api/model/default`. | Unchanged. |
| Effort in the composer | Pi's `defaultThinkingLevel`. Already worked. | Unchanged. |
| Model picker | All 76 Pi models listed (the bridge sends no release date, so Daisy Bloom shows every model by default). | Pi's scoped models (`enabledModels`, as Pi resolves them) and the active model; the rest through search and Settings › Models. |
| Providers / Connect | Pi's providers and credentials (wave 6). | Unchanged. |
| Color scheme | Daisy Bloom follows the system. | Unchanged (see below). |
| Pi keybindings, `hideThinkingBlock`, `outputPad`, terminal settings | Not used. | Unchanged: TUI settings with no Daisy Bloom equivalent. |

Screenshots of the runs: `/tmp/daisy-bloom-pi-config/shots/` (`base-home.png` before, `first-run4.png` first window, `home.png` Home, `picker.png` model picker).

## Projects

`GET /api/project` first registers each folder from Pi's session history (`PiSessionIndex.list()`, the same index the session routes use) that still exists, once per bridge process, with its newest session's time as `time.active`. Folders that no longer exist are left out of the list. A folder's activity moves forward when one of its Pi sessions has newer activity (session listing passes it); a plain location read from Daisy Bloom does not move it, because Daisy Bloom reads the location of every project it adds.

Daisy Bloom's first launch (`apps/desktop/src/workspace/lifecycle/launch/onboarding.rs`) sets those projects as used, in the server's order, and opens a new session in the first. A folder that gets its first Pi session later is listed by the server and shows under Home's other projects; Daisy Bloom does not add it to the used list on its own.

## Models

Daisy Bloom's picker shows a model by default when it has no release date (`time.released: 0`) and hides one released more than six months ago (`crates/session-view/src/pickers/mod.rs` `shown_models`, after `packages/app/src/providers/models.tsx`). A Manage models switch (`ModelPrefs.user`) overrides that default for its model.

The bridge's catalog probe asks Pi for its scoped models (`ctx.scopedModels`, the same set as `/scoped-models`, so Pi's own glob and fuzzy matching applies). When Pi has a scope, every model outside it, except the active model, gets `time.released: 1`. Consequences:

- A first start shows Pi's scoped models.
- A later change to `enabledModels` reaches Daisy Bloom within the catalog cache time (60 s) for every model the user has not switched in Daisy Bloom.
- A switch set in Settings › Models also saves Pi's scope, as `/scoped-models` does: the desktop sends every model Settings shows to `POST /api/pi/scoped-models`, which writes them to the global `enabledModels` as exact `provider/id` entries (glob patterns and `:thinking` suffixes are replaced), or removes `enabledModels` when every model is shown. Switches in the picker's Manage models stay Daisy Bloom only.
- Daisy Bloom does not display release dates, so the placeholder date is not visible.

Alternatives not used: `enabled: false` removes the model from Daisy Bloom entirely (no search, no Settings switch); writing Daisy Bloom's prefs from the bridge is not possible (they are client state) and would fight later Daisy Bloom toggles.

## Windows Git Bash

Selecting **Git Bash** in Daisy Bloom's Terminal settings also selects it for chat commands starting with the next agent run, provided a built-in Pi shell tool is active. **Auto** and other terminal choices leave Pi's shell tools alone. This does not change Pi's settings or share the terminal tab's working directory, environment, or command history with the agent.

## Not taken from Pi

- **Theme.** Pi's `theme` names a theme (`dark`, `light` or a custom one such as `catppuccin-macchiato`), not a color scheme; a custom theme's darkness is not declared. Daisy Bloom's color scheme is client state with no server input. Mapping only `dark`/`light` would need a new server-to-client channel and Rust changes; Pi without a `theme` already picks by the terminal background, which matches Daisy Bloom following the system.
- **Thinking level per scoped model** (`provider/id:high`): Daisy Bloom remembers effort per model in its own prefs.
- **TUI settings** (keybindings, `hideThinkingBlock`, editor and terminal options): no Daisy Bloom equivalent.
