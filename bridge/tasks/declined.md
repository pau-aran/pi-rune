# declined: answer the remaining `501` endpoints the way Daisy Bloom expects

Read `tasks/_wave2-common.md` first. Runs in parallel with `session`.

## Goal
Every request Daisy Bloom makes at boot and when a session opens gets a deliberate answer: an empty result in the recorded shape, or a decline Daisy Bloom tolerates. The bridge log shows no `UNHANDLED` line in the boot, project-open and session-open flows, except for endpoints `session` owns.

## You own
`src/routes/declined.ts` (new), its test, and `contract/boot-requests.md`. Add one spread line in `src/server.ts`. `session` also edits `server.ts` and `boot.ts`; keep your edits to those files to the one line and to deleting placeholders you take over, so the merge stays trivial.

## Build
For each endpoint, read what Daisy Bloom does with the answer (`../crates/opencode-kit/src`, `../apps/desktop/src`), then choose an empty answer in the recorded shape (`contract/endpoints.md`, `contract/capture/*.jsonl`) or a decline (`501` for plain routes, `400 RpcError rpc.unavailable` for RPCs). Pick the answer that hides the feature in Daisy Bloom without an error toast or a retry loop.

- `GET /api/experimental/flag`: must report Code Mode **off** (Pi has ordinary tools).
- `GET /api/experimental/client-mcp`, `GET /api/experimental/automation` (polled every 30 s), `GET /api/experimental/job`, `GET /api/experimental/usage/limits`.
- `GET /api/integration`, `GET /api/plugin`.
- `POST /api/rpc/<id>/<method>`: one handler for all RPCs. `opencode.goal/get` answers `{output:null}`; `experimental.browser/*` and every unknown RPC answer `rpc.unavailable`.

Not yours: `/api/session/**` (including `inbox`, `permission`, `form`, children, `active`). That is the `session` unit.

## Ports and launch
Direct mode only, port `4311`: `bun run src/index.ts serve --port 4311`, then `RUNE_DIRS_ROOT=/tmp/daisy-bloom-declined ~/dev/daisy-bloom/target/dev-fast/opencode-desktop --live --server http://127.0.0.1:4311`. Do not use isolated sidecar mode (port `3084` belongs to `session`). Do not rebuild Daisy Bloom.

## Done when
- `contract/boot-requests.md` lists each endpoint above with its answer and the Daisy Bloom code that justified it.
- A test covers each answer's status and shape.
- A run of Daisy Bloom that opens a project shows no `UNHANDLED` line for these endpoints, and a screenshot you looked at shows no error toast.
- `bun run typecheck` and `bun test` pass; the branch is pushed.
