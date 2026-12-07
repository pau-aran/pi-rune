# core: bridge server skeleton, Daisy Bloom boots against it

## Goal
Daisy Bloom, launched with the bridge as its sidecar, connects and shows its normal home screen instead of "No OpenCode server found".

## You own
`src/index.ts`, `src/server.ts`, `src/events.ts` (a draft exists), `src/routes/**`, and any small helper beside them. `src/pi/**` belongs to the `pi` branch: use no Pi process in this task.

## Build
1. **Entry** (`src/index.ts`): `serve [--service] [--hostname H] [--port P]`. Daisy Bloom launches exactly `bun run --cwd <repo> --define=OPENCODE_VERSION=process.env.OPENCODE_VERSION src/index.ts serve --service ...` (see `apps/desktop/src/workspace/servers/sidecar/` in Daisy Bloom).
2. **Registration and auth**: the sidecar contract in `PLAN.md` 7.3. Mirror `packages/cli/src/services/service-registration.ts` in `~/dev/refs/anomalyco_opencode` for the file's shape and write order.
3. **Router**: a table of `METHOD path-pattern -> handler`. Any unmatched `/api/*` request is logged to stderr as `UNHANDLED <method> <path>` and answered `501` JSON.
4. **Event stream**: `GET /api/event` from `src/events.ts`, per `PLAN.md` 7.4.
5. **Boot endpoints**: serve, with typed minimal data, each endpoint Daisy Bloom requests before its home screen is usable. Discover them from the `UNHANDLED` log, then read Daisy Bloom's parser for that endpoint (`crates/opencode-kit/src`) before choosing the response. Sessions, models and agents may be empty or single-entry stubs for now.

## Ports
Isolated sidecar mode uses the fixed port `3084`. For direct runs use `4310` with `--server http://127.0.0.1:4310`.

## Launch for verification
```sh
RUNE_DIRS_ROOT=/tmp/daisy-bloom-core OPENCODE_DESKTOP_ISOLATED_SERVER=1 \
OPENCODE_DESKTOP_CLI_DEV="$PWD" OPENCODE_VERSION=daisy-bloom-dev \
../target/dev-fast/opencode-desktop --live
```

## Done when
- The launch above shows Daisy Bloom's home screen with no server-error dialog, confirmed by a screenshot you looked at.
- `contract/boot-requests.md` lists every request Daisy Bloom made during boot and its status: `served` or `501`.
- Tests cover registration file shape, auth accept/reject, the `501` fallback, and the `server.connected` first frame.
