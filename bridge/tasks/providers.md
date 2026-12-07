# providers: register providers and control models from Daisy Bloom

Bridge, TypeScript. Read `tasks/_wave6-common.md` first.

## Problem (orchestrator's audit, verify it)

- `src/routes/declined.ts` answers `GET /api/integration` with `data: []`. Daisy Bloom's Connect dialog (`features/connect`, opened by `+` beside model search, `/connect`, Settings › Providers) and Settings › Providers (`features/settings/src/pages/providers.rs`) are built from integrations, so there is nothing to connect and no way to add a key or sign in.
- `src/catalog/map.ts` `mapPiProviders` emits no `integrationID` (Daisy Bloom reads it: `features/connect/src/catalog.rs::parse_providers`), so provider rows have no connection.
- Providers are derived only from `get_available_models`, which lists models whose provider already has credentials. A provider Pi knows but has no key for never appears.
- After any change the catalog cache (`src/catalog/store.ts`, 60 s TTL) keeps serving the old list.

First reproduce: run the bridge and Daisy Bloom, open Settings › Providers, Settings › Models, the Connect dialog and the model picker, and record what is missing (PNGs). Find any other reason models do not show (e.g. the picker filtering on integrations or on provider `activation`).

## Build

1. **Integrations from Pi.** Serve `/api/integration` (and the connect endpoints Daisy Bloom calls: read `features/connect/src/run.rs`, `crates/opencode-kit/src/integration.rs`, and the contract `contract/opencode-openapi.json` paths `/api/integration*`) built from Pi's providers: every provider Pi can use (built-in plus `models.json` custom ones), connected or not, with its auth methods (API key; account sign-in where Pi supports it).
2. **Connect and disconnect through unmodified Pi**: `pi auth login <provider> --api-key`, `pi auth login <provider>` (browser / `--no-browser` device code), `pi auth logout <provider>`, `pi auth check --json` (see `pi auth --help`). Never write `auth.json` yourself. Map Pi's sign-in prompts onto the OAuth/attempt endpoints Daisy Bloom drives, or answer `501` for a method you cannot carry and say why.
3. **Refresh.** After connect/disconnect invalidate the catalog and emit the event Daisy Bloom listens for so the picker, Settings › Providers and Settings › Models update without a restart (find the event in Daisy Bloom or the contract).
4. **Models.** Every model `pi --list-models` shows must appear in Settings › Models and the picker; Settings › Models switches must hide/show them. Decide whether Pi's own `enabledModels` scope should be reflected; report the decision.

## You own
`src/routes/declined.ts` (the integration entry only), new `src/routes/integration.ts`, `src/catalog/**`, `src/routes/catalog.ts`, their tests, `docs/` for what you add. No files outside `bridge/`.

## Ports
Bridge `4331`, `RUNE_DIRS_ROOT=/tmp/daisy-bloom-providers`, `XDG_STATE_HOME=/tmp/daisy-bloom-providers/state`, `PI_CODING_AGENT_DIR=/tmp/daisy-bloom-providers/pi-agent` for any connect/disconnect run (copy `models.json` from `~/.pi/agent` if you need custom providers; never credentials).

## Done when
PNGs you looked at show: Settings › Providers with connected and not-yet-connected providers; the Connect dialog connecting one provider by API key (a fake key is fine against the isolated agent dir; show it appears as connected) and disconnecting it; Settings › Models listing all models with a switch that hides one from the picker. Tests cover the Pi-to-integration mapping. Commit each step separately and push.
