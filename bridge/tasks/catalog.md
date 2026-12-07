# catalog: models, effort levels and commands come from Pi

Read `tasks/_wave2-common.md` first.

## Goal
Daisy Bloom's model picker lists the models Pi has, its effort picker lists Pi's thinking levels, switching either changes the Pi session, and the `/` menu lists Pi's commands and skills.

## You own
`src/routes/catalog.ts`, `src/catalog/**`, and their tests.

## Build
1. **Read side:** provider list, model list, default model, agent list, command list, skill list, shaped as in the `boot` and `model` scenarios of `contract/endpoints.md`.
   - Models, thinking levels and commands come from Pi's RPC (`get_available_models`, `get_available_thinking_levels`, `get_commands`; see Pi's `docs/rpc-commands.md`). A sessionless Pi process (`--no-session`) can answer these; cache the answers and decide when they refresh.
   - Pi's thinking levels become the model's variants in OpenCode's shape, so Daisy Bloom's effort picker shows them.
   - Pi has one agent. Serve exactly one, shaped so Daisy Bloom's agent picker behaves sensibly with a single entry.
2. **Write side:** Daisy Bloom sends the model pick only when a prompt goes out, immediately before it. The session model-switch endpoint maps to `set_model` and `set_thinking_level` on that session's Pi process, and emits the event the `model` scenario shows.

The `session` unit owns `src/routes/session.ts`; put the model-switch route in your own file.

## Ports and launch
Use direct mode on port `4312`: start the bridge yourself, then run Daisy Bloom with `--server http://127.0.0.1:4312` and `RUNE_DIRS_ROOT=/tmp/daisy-bloom-catalog`.

## Done when
- Screenshots you looked at show Daisy Bloom's model picker with Pi's models, the effort picker with Pi's levels, and the `/` menu with Pi's commands.
- Tests cover the Pi-to-OpenCode model mapping with fixture data, and one test against real Pi checks the catalog is non-empty and matches `pi --list-models` in count.
- Your report states how an unselectable or unauthenticated model appears, and what happens on a model switch for a session that has no live Pi process.
