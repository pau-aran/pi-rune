# pi: RPC client, process pool, session index

## Goal
A typed, tested layer the bridge can call to run Pi sessions and list them, with no HTTP or OpenCode knowledge inside it.

## You own
`src/pi/**` and its tests. The HTTP server belongs to the `core` branch.

## Build
1. **`src/pi/rpc.ts`: one Pi process.**
   - Spawns `pi --mode rpc` with given args and cwd.
   - Framing, correlation, errors and shutdown follow Pi's `docs/rpc.md` exactly (strict LF framing; correlate by `id`; orderly shutdown by closing stdin, kill only after a grace period).
   - Delivers session events and `extension_ui_request` records to listeners; can send `extension_ui_response` (`docs/rpc-extension-ui.md`).
   - Surfaces startup failure and unexpected exit as typed errors carrying captured stderr. Pending requests reject on exit.
   - Types come from the Pi package (`RpcCommand`, `RpcResponse`, `RpcSessionState`, `JsonAgentSessionEvent`, `RpcExtensionUIRequest`, `RpcExtensionUIResponse`). Pi's own `RpcClient` is unusable here: it hard-codes `node <cliPath>` and cannot answer extension UI requests.
2. **`src/pi/sessions.ts`: the session index.**
   - Lists sessions from Pi's session files without starting Pi: id, cwd, created time, last-activity time, name (latest `session_info`), first user message text, parent session. Format: Pi's `docs/session-format.md`.
   - Resolves the session directory the way Pi does (CLI flag, env var, setting, default). Check Pi's docs for the precedence.
   - Cached per file by path, mtime and size: a relist with nothing changed reads no file bodies.
   - Finds the file for a given session id.
3. **`src/pi/pool.ts`: live processes.**
   - `acquire(sessionId, cwd)` returns the live process for that session, starting one when needed: `--session <file>` for a session that exists on disk, `--session-id <id>` for a new one (Pi accepts Daisy Bloom's `ses_...` ids and writes the file on the first message).
   - At most 8 live processes. A process idle for 10 minutes is shut down. A process with a run in flight (between `agent_start` and `agent_settled`) is never evicted. Both limits are constructor options.
   - When the pool is full of busy processes, `acquire` fails with a typed error.

Pi's docs: `~/.local/share/mise/installs/pi/1.7.0/pi/docs`. Pi's source for reference: `~/dev/refs/earendil-works_pi/packages/coding-agent/src/modes/rpc`.

## Tests
Run against the real `pi` with `--session-dir <tmpdir>`. Use commands that make no model call (`get_state`, `get_commands`, `set_session_name`, `get_entries`, ...). One end-to-end prompt test may exist behind `DAISY_BLOOM_LIVE_TEST=1`. Session-index tests use fixture JSONL files you write.

## Done when
- The three modules are exported from `src/pi/index.ts` with the tests above passing.
- Verified against real Pi: start, command round trip, concurrent commands correlated by id, orderly shutdown, unexpected-exit handling, eviction, resume of an evicted session from its file.
- `docs/pi-layer.md` states the public API in under a page, plus anything in Pi's RPC behaviour that differed from its docs.
