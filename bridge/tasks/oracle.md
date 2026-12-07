# oracle: record what Daisy Bloom really asks of a real OpenCode server

## Goal
Ground truth for the bridge: the exact requests Daisy Bloom makes and the exact responses and events a real OpenCode server gives, for the core flows.

## You own
`tools/**`, `contract/capture/**`, `contract/endpoints.md`. The bridge itself (`src/**`) belongs to other branches.

## Steps
1. **Build the matching server.** OpenCode source at the rev Daisy Bloom targets is checked out in `~/dev/refs/anomalyco_opencode` (`d39473afce`). Install its dependencies and find how to run its server from source so that `GET /api/info` answers. The installed `opencode` 1.19.6 is too old (no `/api/info`, no `serve --service`). Use an isolated `XDG_STATE_HOME`, `XDG_DATA_HOME` and `XDG_CONFIG_HOME` under `/tmp/daisy-bloom-oracle` so the user's real OpenCode state is untouched.
2. **Logging proxy** (`tools/capture-proxy.ts`): a reverse proxy that forwards to the server and appends one JSON line per request (method, path, query, request body, status, response content type, response body) and per SSE frame, with timestamps. Redact the `Authorization` header and any credential fields.
3. **Capture scenarios**, each to `contract/capture/<scenario>.jsonl`, running Daisy Bloom with `--server http://127.0.0.1:4321`:
   - `boot`: launch to a usable home screen.
   - `project`: open a scratch git repo created under `/tmp/daisy-bloom-oracle`.
   - `session`: new session, one prompt that makes the model call at least one tool, streamed to completion.
   - `interrupt`: a prompt stopped mid-stream.
   - `model`: switch model and effort.
   - `workspace`: file tree, a file read, a diff, a terminal tab.
   Drive Daisy Bloom with its scripted input (`--script`; see Daisy Bloom's `AGENTS.md` and `README.md`). A scenario that needs model credentials you lack is recorded as blocked in `endpoints.md`, with the reason.
4. **`contract/endpoints.md`**: every endpoint and event type Daisy Bloom used, ranked `boot-critical`, `core`, `later`, or `unused-in-capture`, each with the scenario that hit it and anything about the real response that the OpenAPI schema does not say (ordering, optional fields actually present, timing between events).

## Ports
Server `4320`, proxy `4321`.

## Done when
- `boot`, `project` and `session` are captured from a real server, or each missing one is recorded as blocked with the exact failure.
- `contract/endpoints.md` is complete for everything captured.
- The event order of one full prompt turn (from prompt POST to idle) is written out in `endpoints.md` as a numbered sequence.

If the source build does not work after a focused attempt, stop and report the failure with its log. Do not substitute a different OpenCode version without saying so.
