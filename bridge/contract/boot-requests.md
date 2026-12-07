# Daisy Bloom desktop boot requests

## Deliberate declined and empty routes (`src/routes/declined.ts`)

Every non-session endpoint Daisy Bloom sends during boot, project open, model picker open,
and session open has an explicit handler chosen from Daisy Bloom's client and UI code so
unsupported OpenCode features stay hidden without error toasts or retry loops.
Location-scoped `200` responses echo `location[directory]` (normalized via
`requestDirectory`, falling back to `process.cwd()`). Untagged `501` responses omit
`_tag` so Daisy Bloom's `is_*_endpoint_unsupported` checks recognize them as absent features
rather than server errors.

| Endpoint | Bridge answer | Daisy Bloom code justifying the choice |
| --- | --- | --- |
| `GET /api/experimental/flag` | `200` `{ location: { directory }, data: { full_codemode: false } }` | `crates/opencode-kit/src/client/plugins.rs:125-157` (`Server::flags`) parses `location.directory` and the boolean flag map; `apps/desktop/src/session/meta/flags.rs:217-246, 454-456` caches `FlagEntry::Loaded` per directory with no retries and reads `full_codemode`. Explicitly reports Code Mode off because Pi uses ordinary tools. |
| `GET /api/experimental/client-mcp` | `501` `{ message: "Client MCP is not supported" }` | `crates/opencode-kit/src/client/mcp/native.rs:58-62, 105-110` (`dial`, `run_worker`) treats HTTP `404`/`405`/`501` on the WebSocket upgrade as `ConnectOutcome::Unsupported`, transitioning to `ClientMcpStatus::Unsupported` and sleeping quietly for `UNSUPPORTED_RETRY` (60 s, `crates/opencode-kit/src/client/mcp/mod.rs:33, 118-119, 255`) instead of fast 500 ms–10 s reconnects, with no error toast. |
| `GET /api/experimental/automation` | `501` `{ message: "Automations are not supported" }` | `crates/opencode-kit/src/client/automations.rs:18-30` (`is_automation_endpoint_unsupported`) maps `404`/`405`/`501` to `AutomationEndpoint::Unsupported`. `apps/desktop/src/surfaces/automations/source.rs:328-333, 441-449, 585-593` transitions the server to `FetchPhase::Unsupported`, clearing rows, keeping `is_failed` false, and setting `want_due = None` so the 30 s background poll stops completely. |
| `GET /api/experimental/job` | `501` `{ message: "Background jobs are not supported" }` | `crates/opencode-kit/src/client/jobs.rs:40-57` (`is_job_endpoint_unsupported`) maps untagged `404`/`405`/`501` to `JobEndpoint::Unsupported`. `features/subagents/src/shells/mod.rs:323-328`, `features/subagents/src/jobs.rs:82-88`, and `crates/opencode-kit/src/model/job.rs:328-336, 363-369` cache `JobLoadPhase::Unsupported` per server, suppressing error toasts and skipping `/api/experimental/job` on later session opens until reconnect. |
| `GET /api/experimental/usage/limits` | `200` `{ location: { directory }, data: null }` | `plugins/usage/init.luau:95-107, 185-206` (`refreshForPicker`, `syncUsage`) and `plugins/usage/limits.luau:230-243` (`isSignedOutResponse`): a `501` causes `syncUsage` to emit `{ type = "failed" }` in the Usage dialog, whereas `200 { location, data: null }` matches `isSignedOutResponse` (`"data": null`), clearing model-picker badges and entering the clean signed-out state with no error. |
| `GET /api/integration` | `200` `{ location: { directory }, data: [...Pi providers, ...MCP catalog] }` (`src/routes/integration.ts`, `src/mcp/routes.ts`) | `crates/opencode-kit/src/integration.rs` (`Server::integrations`) has no `Unsupported` variant; `501` makes `features/connect/src/catalog.rs` (`apply_read`) return `ok = false`. The MCP catalog's three integrations (`mcp-snowflake`, `mcp-bigquery`, `mcp-databricks`) carry `metadata.source: "mcp"`, which `features/connect/src/view.rs` (`groups`) filters out of the provider Connect list. |
| `GET /api/mcp` | `200` `{ location: { directory }, data: [snowflake, bigquery, databricks] }` (`src/mcp/routes.ts`) | The MCP catalog (`docs/mcp-catalog.md`). Each server is `needs_auth` until connected, then `connected`, `disabled` (switch off), `pending` (connecting), `failed`, or `needs_auth` with a message when only a new sign-in helps. Listing waits up to 10 s for servers that are connecting. |
| `GET /api/plugin` | `200` `{ location: { directory }, data: [] }` | Rust callers (`crates/opencode-kit/src/client/plugins.rs:59-67`, `features/settings/src/jobs.rs:216-222`, `features/settings/src/pages/extensions.rs:235-242`, `apps/desktop/src/plugin_host/services/plugins.rs:72-80`, `apps/desktop/src/surfaces/browser/rpc/workers.rs:66-80`) treat `200 { data: [] }` and `501` identically (empty list, update controls hidden because `has_packages` is false), while `plugins/details/lists.luau:29, 139-162` turns `501` into `{ kind = "failed" }` in the Extensions popover and `200 { location, data: [] }` into `{ kind = "ready", items = {} }`. |
| `POST /api/rpc/opencode.goal/get` | `200` `{ output: null }` | `plugins/goal/init.luau:67-78` and `plugins/goal/machine.luau:12-14, 65-78`: non-2xx responses trigger 3 retries (`1s, 2s, 4s`), whereas `200 { output: null }` parses to `nil` and settles immediately into `{ kind = "live", goal = nil }`, hiding the goal composer pill with zero retries. |
| `POST /api/rpc/experimental.browser/<method>` | Served (`src/browser/routes.ts`): `attach` is held until the desktop detaches (`{ output: "closed" }`) or another window attaches (`"replaced"`), with `rpc.experimental.browser.control` `attached`/`command`/`cancel` frames on `/api/event`; `state`, `command`, `result` answer `{ output }`. The capability probe (`state` with `{}`) gets `400 rpc.invalid_input`. `tunnel.*` answer `400` `{ _tag: "RpcError", type: "unavailable", message: "Browser stream tunnel is disabled.", data: {} }`, as upstream does with streaming off. | `crates/opencode-kit/src/client/browser_rpc/http.rs` (`browser_rpc_probe`: `rpc.invalid_input` means supported; `classify_attach_error`); `crates/opencode-kit/src/client/browser_rpc/machine.rs` (`attached` v4 without `tunnel.ws.v1` skips the ticket); `apps/desktop/src/surfaces/browser/rpc/tunnel.rs:51-55, 125-127` (a local sidecar session never opens the remote tunnel). The app calls `tunnel.*` only for remote servers, and the bridge is local. |
| `POST /api/rpc/<id>/<method>` (any other plugin's RPC) | `400` `{ _tag: "RpcError", type: "rpc.not_found", message: "RPC not found: <id>" }` | Deliberate difference from `contract/capture/boot-cold.jsonl` and `project.jsonl` (which recorded `rpc.unavailable`): `rpc.not_found` maps to an unsupported RPC in Daisy Bloom's clients with no retry or toast. |

## Observed boot and project-open trace (Wave 2, port `4311`)

Verified on Linux against `bun run src/index.ts serve --port 4311` with
`RUNE_DIRS_ROOT=/tmp/daisy-bloom-declined` and `--realtime --harness-writes --client-mcp`:

- Boot onto `Default Project` produced zero `UNHANDLED` lines and zero error toasts:
  - `POST /api/rpc/experimental.browser/state` → `400` (`rpc.not_found`, probed once)
  - `GET /api/experimental/automation` → `501` (requested once, polling stopped)
  - `GET /api/experimental/client-mcp?...&name=rune` → `501` (backed off quietly)
  - `GET /api/experimental/flag?...` → `200` (`{ full_codemode: false }`, cached once per directory)
- Opening `/tmp/daisy-bloom-declined/repo` and the model picker additionally hit
  `GET /api/integration?...` → `200` (`data: []`), with zero `GET /api/plugin`
  burst and no `UNHANDLED` line outside `/api/session` (the only remaining
  `UNHANDLED` was `POST /api/session`, owned by the `session` unit).

## Historical Wave 1 baseline (`core` capture)

Originally captured on Linux with Daisy Bloom `0ce0b84f`, `--live`, the isolated sidecar on port
`3084`, and a fresh `RUNE_DIRS_ROOT=/tmp/daisy-bloom-core` before `workspace`, `catalog`,
and `declined` routes existed. Query parameters below are decoded for readability;
`<draft>` is `/tmp/daisy-bloom-core/Documents/Default Project`.

| Request | Wave 1 status | Current status (after `workspace`, `catalog`, `declined`) |
| --- | --- | --- |
| `GET /api/info` | served | served (`src/server.ts`) |
| `GET /api/project` | served | served (`src/routes/workspace.ts`) |
| `GET /api/session?limit=120` | served | placeholder (`src/routes/boot.ts`, owned by `session`) |
| `GET /api/session/active` | served | placeholder (`src/routes/boot.ts`, owned by `session`) |
| `GET /api/model` | served | served (`src/routes/catalog.ts`) |
| `GET /api/provider` | served | served (`src/routes/catalog.ts`) |
| `GET /api/agent` | served | served (`src/routes/catalog.ts`) |
| `GET /api/config` | served | `[]`, or the terminal shell picked in Settings (`src/routes/workspace.ts`) |
| `GET /api/location` | served | served (`src/routes/workspace.ts`) |
| `GET /api/event` | served | served (`src/server.ts` / `src/events.ts`) |
| `GET /api/experimental/flag` | 501 (unhandled) | `200` `{ location, data: { full_codemode: false } }` (`src/routes/declined.ts`) |
| `GET /api/integration` | 501 (unhandled) | `200` `{ location, data }`: Pi providers and the MCP catalog (`src/routes/integration.ts`) |
| `GET /api/location?location[directory]=<draft>` | served | served (`src/routes/workspace.ts`) |
| `GET /api/agent?location[directory]=<draft>` | served | served (`src/routes/catalog.ts`) |
| `GET /api/command?location[directory]=<draft>` | 501 (unhandled) | served (`src/routes/catalog.ts`) |
| `GET /api/experimental/client-mcp?location[directory]=<draft>&name=rune` | 501 (unhandled) | `501` JSON (`src/routes/declined.ts`) |
| `GET /api/vcs?location[directory]=<draft>` | 501 (unhandled) | served (`src/routes/workspace.ts`) |
| `GET /api/worktree?projectID=local_c78cc39e061980a1` | 501 (unhandled) | served (`src/routes/workspace.ts`) |
