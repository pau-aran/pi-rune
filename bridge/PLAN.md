# Daisy Bloom + Pi: iteration 1 plan

## 1. Findings

### OpenCode (Rune) (`anomalyco/opencode-rune`, MIT, default branch `dev`)
- Rust/Rune desktop app. About 3,200 commits. Upstream is very active: ledger round 335, and it pins a new `anomalyco/rune` rev every few days.
- **Backend seam = `crates/opencode-kit`** (~20k lines). It is an HTTP + SSE client for OpenCode's `/api/*` server, with ~100 distinct endpoints and ~60 event types (`session.text.delta`, `session.tool.called`, `form.created`, …). Calls also leak into `apps/desktop` (18 files) and ~15 `features/*` crates.
- Upstream does not embed an agent. It **spawns `opencode serve` as a sidecar** (`apps/desktop/src/workspace/servers/sidecar/cli.rs`) or connects to `OPENCODE_SERVER_URL`.
  - `OPENCODE_DESKTOP_CLI_DEV=<dir>` (unpackaged builds only) runs `bun run --cwd <dir> src/index.ts serve …`.
  - This gives a working injection point **without changing upstream code**.
- Upstream already handles missing backend features: `is_{plugin,job,automation}_endpoint_unsupported` hides those features when the server returns "unsupported".
- Extension surface already exists: Luau plugins (`plugins/*`, hot reload), feature crates (`features/*`), and a plugin "server sources" bridge.
- Repo policy: no tests, explicit state machines, and `scripts/guardrails.sh`. Any patch to the app must follow these rules.

### Pi (`earendil-works/pi`, MIT)
- `pi --mode rpc` speaks JSONL over stdio: commands, responses, events, and extension UI requests.
- **One active session per process.** It has `new_session` and `switch_session`, but there is no multi-session server and no session-list command. Sessions are JSONL files under `~/.pi/agent/sessions/`.
- No built-in permission prompts. Extensions ask the user through `extension_ui_request` (`select`, `confirm`, `input`, `editor`, plus fire-and-forget `notify`, `setStatus`, `setWidget`).
- Pi has no fs, vcs, worktree, or PTY APIs. Pi does agent work only.
- Pi ships a typed `RpcClient` and `rpc-types.ts` in TypeScript.

### The gap
Daisy Bloom expects a **multi-session HTTP server with workspace services**. Pi provides a **single-session stdio agent**. Something has to translate between the two. The main design decision is where that translation lives.

## 2. Architecture decision

| Option | Daisy Bloom diff | Upstream merge pain | Notes |
|---|---|---|---|
| A. Rewrite `opencode-kit` in Rust to call Pi RPC | Very large (kit + desktop + features) | Severe: kit changes in most upstream syncs | Violates "minimize divergence" |
| **B. Bridge sidecar that serves OpenCode's `/api` and drives `pi --mode rpc`** | ~0 at first, then a few small patches | Low | **Recommended** |
| C. Same as B, written in Rust | ~0 | Low | Loses Pi's typed `RpcClient`. JSON translation is more work in Rust |

**Recommended: B, written in TypeScript on Bun**, as a separate repo (`daisy-bloom`):

```
Daisy Bloom (fork, nearly untouched) ──HTTP/SSE /api/*──▶ daisy-bloom bridge (Bun) ──JSONL stdio──▶ pi --mode rpc (×N, unmodified)
                                                        │
                                                        └─ local services: fs, vcs, worktree, pty, session index
```

- **Session pool:** run one `pi --mode rpc --session <file>` per *live* session (open tab or running). Idle processes are evicted and resume from the JSONL file when needed again.
- **Session index:** the bridge lists sessions by reading Pi's session-file headers. It does not use Pi's internals, only its documented on-disk format.
- **Pi stays unmodified:** pin `@earendil-works/pi-coding-agent` as a dependency (its binary, `RpcClient`, and types). Update it independently.

### Mapping (first pass; Phase 0 will confirm it)
| OpenCode wire format | Pi RPC |
|---|---|
| `POST session/{id}/prompt`, inbox delivery (now/queued) | `prompt`, `steer`, `follow_up` |
| `interrupt` / `stop` | `abort` |
| `GET session/{id}/message` | `get_messages` → translate to `opencode_kit::model::Message` |
| `session.text.*` / `session.reasoning.*` | `message_update` (`text_delta` / `thinking_delta`) |
| `session.tool.*` | `tool_execution_start/update/end` |
| `session.execution.*`, `session.step.*` | `agent_start`, `turn_*`, `agent_end`, `agent_settled` |
| `session.compaction.*`, `session.retry.scheduled` | `compaction_*`, `auto_retry_*` |
| `/api/provider`, `/api/model`, `session/{id}/model` | `get_available_models`, `set_model` (thinking level → OpenCode "variant") |
| `/api/command`, `/api/skill` | `get_commands` |
| `fork`, `rename`, `compact`, `export`, `shell` | `fork`, `set_session_name`, `compact`, `export_html`, `bash` |
| `form.created` / `form` reply | `extension_ui_request` dialog ↔ `extension_ui_response` |
| toasts, status | `notify`, `setStatus` |
| `fs/*`, `vcs/*`, `worktree`, `location`, `project`, `pty` | **bridge-local** (Node fs, git CLI, a PTY library) |
| automations, jobs, plugins, mcp, integrations, browser tunnel, pairing, media | return "unsupported" so Daisy Bloom hides them |
| agents, subagents/children, permissions | one `pi` agent, empty children, no permissions (Pi extensions use forms instead) |

**Known parity gaps:** OpenCode's file-snapshot revert/take-back (Pi has tree/fork but no file snapshots), multiple agents, and subagents. Mark these as unsupported. Do not fake them.

### Extension architecture (seams only in iteration 1)
1. **Agent side:** Pi extensions (tools, commands, skills). These are unchanged and are Pi's own system.
2. **Transport:** the bridge forwards `setWidget` / `setStatus` / `notify`, and `CustomMessage` entries (keyed by `customType`), as namespaced `pi.*` events on `/api/event`. This is generic passthrough with no domain logic.
3. **UI side:** Daisy Bloom Luau plugins subscribe to `pi.*` events and render panels or viewers. Future AutoCAD or other viewers become Pi extension + Luau plugin pairs. Neither Pi nor the bridge needs to change.

## 3. Fork vs clone (audit)

| | GitHub fork | Clone + push to a new repo |
|---|---|---|
| Visibility | Must stay public | Can be private |
| PRs to upstream (to upstream our small seams) | One click | Needs a separate fork anyway |
| Sync | "Sync fork" button + `upstream` remote | `upstream` remote only (same git workflow) |
| Actions | Disabled by default (good: `release.yml` signs and uploads to anoma.ly) | Enabled, so upstream workflows must be removed or disabled |
| Code search / identity | Forks are less discoverable, show "forked from" | Standalone product identity |
| Reversibility | Detaching a fork needs GitHub Support | Cannot become a fork later |

**Recommendation: GitHub fork** (`pau-aran/opencode-rune`):
- The fork carries only a thin patch set. The real product code lives in `pau-aran/daisy-bloom` (the bridge), which can be private if you want.
- The few Daisy Bloom patches we need are generic (for example, "custom sidecar command for packaged builds"). They are good upstream PR candidates, and every patch that lands upstream is a patch we no longer have to carry. Only a fork makes those PRs easy.
- Choose clone + private only if the Daisy Bloom side must stay private. You lose easy upstream PRs.

**Branch model:** keep `dev` as a clean mirror of upstream and do all work on `main`. Merge `upstream/dev` into `main` on a regular schedule (do not rebase a published branch). Keep each Daisy Bloom patch a small, separate commit so it is easy to audit. Before publishing builds, also rebrand the product (OpenCode is a trademark).

## 4. Phases

### Phase 0: Contract capture (no app changes)
- Run unmodified OpenCode (Rune) against the local `opencode serve` through a logging proxy. Record every request, response, and SSE event for: boot, list sessions, new session, prompt with streaming and tools, interrupt, model switch, terminal, file tree, diff.
- Output: `contract/` fixtures and a list of endpoints ranked by need (boot-critical / core / later / unsupported).
- Record the OpenCode version that upstream `dev` targets.
- **Exit:** we know the minimum endpoint set that Daisy Bloom needs to boot and run a session.

### Phase 1: Walking skeleton
- Bridge: `serve` entrypoint, `/api/info`, `/api/event` SSE, session index, a pool with one Pi process, prompt and streaming text.
- Launch it with `OPENCODE_DESKTOP_CLI_DEV=<repo>/bridge`. No Daisy Bloom changes.
- Isolate storage: Daisy Bloom and the bridge must not use `~/.local/state/opencode/service.json` or the real OpenCode (Rune) data dir. Use isolated mode or a separate data dir.
- **Exit:** type a prompt in Daisy Bloom and see Pi's streamed reply.

### Phase 2: Core parity
- Tool events, reasoning, compaction, retry, abort, steer/follow-up queue, models and thinking, commands and skills, fork, rename, export, `!shell`, and extension UI dialogs as forms.
- Bridge-local services: fs list/read/find, vcs status/diff/branch, worktrees, PTY (terminal tab).
- Multi-session pool with idle eviction. Return "unsupported" for everything out of scope.
- **Exit:** daily-driver use on a real repo across several tabs.

### Phase 3: Extension seam
- `pi.*` event passthrough plus one minimal example Luau plugin that renders a `setWidget` payload. This proves the seam end to end. It is not a product feature.
- Document the contract (`docs/extensions.md`).

### Phase 4: Daisy Bloom patches and stabilization
- Smallest Daisy Bloom patches, each a separate commit on `main` and offered upstream where generic: sidecar command override in packaged builds, branding and app ID, and any feature gates that "unsupported" responses do not already cover.
- Bridge contract tests replay the Phase 0 fixtures. These tests live in `daisy-bloom`; the app's no-tests policy stays intact.
- Parity check: the same prompt in standalone `pi` and in Daisy Bloom should produce equivalent session JSONL.
- Performance: time to first token versus the CLI, memory per pooled process, and SSE latency.
- Upstream-sync runbook: after each upstream merge, re-run Phase 0 capture and diff it against the fixtures.

## 5. Risks
- **OpenCode `/api` keeps moving.** Upstream follows OpenCode `dev`, including `experimental` routes. Mitigations: pin merges on purpose, use the contract diff from Phase 0 on every sync, and keep translators in one module per resource.
- **Process-per-session memory** (one Node process each). Mitigation: pool limit plus idle eviction.
- **Translation lossiness** (Pi message model vs OpenCode parts). Mitigation: Pi's JSONL stays the source of truth, and the bridge only projects it.
- **Hidden OpenCode assumptions** in UI flows (Zen sign-in, provider connect, sharing). Phase 0 will find these. Gate them in Phase 4.

## 6. Decisions
1. **Public GitHub fork:** `pau-aran/opencode-rune` is created. `origin` is the fork, `upstream` is anomalyco. Work happens on a local `pi` branch (nothing is pushed yet).
2. **Platforms:** Linux first. The bridge must stay cross-platform: no shell-isms, `path` APIs only, and a PTY library that works on Windows ConPTY and macOS.
3. **Web (wasm) build:** out of scope for iteration 1 (see 7.6 about the browser pane).
4. **Bridge:** TypeScript on Bun.

## 7. Findings from exploration (after the first draft)

### 7.1 The contract is machine-readable
- Upstream `dev` tracks `anomalyco/opencode` at `d39473afce` (`docs/upstream-sync/ledger.md`).
- That rev ships `packages/protocol/openapi.json`, with 159 paths, 561 schemas, and a typed `V2Event` union of 105 event types.
- Plan: vendor this file into `contract/` together with the rev, and generate TS types with `openapi-typescript`. Every route handler and every published event is then checked against the contract at compile time.
- On each upstream sync, diff the new `openapi.json` against the vendored one. This replaces most of the manual capture work in Phase 0.
- Tooling note: `openapi-typescript` needs TypeScript 5. TS 7 (native) has no compiler API.

### 7.2 The local `opencode` (1.19.6) is not the target server
- It does not serve `/api/info`, which Daisy Bloom requires. Phase 0 traffic capture therefore needs OpenCode built from source at `d39473afce`.
- That build can be launched through `OPENCODE_DESKTOP_CLI_DEV=<dir>`, which runs `bun run --cwd <dir> src/index.ts`. Still to check: which package dir is the right one.

### 7.3 Sidecar contract the bridge must honor (no Daisy Bloom change)
- Daisy Bloom runs `<cmd> serve --service`. In isolated mode it adds `--hostname 0.0.0.0 --port 3084` and sets `XDG_STATE_HOME` to Daisy Bloom's data dir.
- The service registers itself by atomically writing `<state>/opencode/service.json` (or `service-local.json`) with `{id, version, url, pid, password}`, mode 0600.
- Daisy Bloom polls `GET /api/info` and needs `version`, plus a `pid` that matches the registration.
- Auth is `Basic base64("opencode:<password>")`.
- `OPENCODE_DESKTOP_CLI_DEV` only works in debug builds. Packaged builds need a Daisy Bloom patch: a configurable sidecar command (Phase 4).
- **Isolation:** always run Daisy Bloom with `OPENCODE_DESKTOP_ISOLATED_SERVER=1` or `RUNE_DIRS_ROOT`, so the bridge never overwrites the real OpenCode `service.json`.

### 7.4 Wire details
- **SSE:** each frame is `data: {id:"evt_…", created, type, data, durable?}`. The first frame must be `server.connected` (Daisy Bloom's handshake). Keep a heartbeat comment, because Daisy Bloom's read timeout is 45 s.
- **Unsupported routes:** return `404` without an error tag, or `405`/`501`. Daisy Bloom then hides plugins, jobs, and automations. Never answer with HTML: Daisy Bloom treats that as "not OpenCode".
- **ID prefixes:** `ses_`, `msg_`, `evt_`. Daisy Bloom generates session IDs on the client (`create_session_as`).

### 7.5 Pi facts verified
- `pi --mode rpc --session-id ses_…` accepts Daisy Bloom's IDs unchanged. Session ID = Pi session ID, so no mapping table is needed. Pi writes the file lazily, on the first message.
- Session files are `<sessionDir>/--<cwd>--/<ts>_<id>.jsonl`. The header has `id` and `cwd`. `session_info` entries carry the name. This is enough to build the session list without starting any Pi process.
- Pi's `RpcClient` spawns `node <cliPath>` and cannot answer `extension_ui_request`. The bridge needs its own thin JSONL client (about 150 lines) and should import only Pi's **types**.
- The user's global Pi extensions load in RPC mode as well, as they should for parity with standalone Pi.

### 7.6 Browser
Daisy Bloom has two different "browsers":
- **Browser pane:** a CEF sidecar that runs inside the desktop app. It is client-side, so it keeps working with the bridge unchanged. Its *agent-driven* side (`/api/experimental/browser/tunnel`, `browser_rpc`) is an OpenCode server feature. Return "unsupported" in iteration 1. Later, a Pi extension could drive the pane through that tunnel, and the pane is the natural host for future HTML-based custom viewers.
- **`apps/web`:** a wasm/WebGPU build of the whole app. Out of scope.

### 7.7 Build environment
- Rust comes from `~/.cargo/bin` (not on PATH).
- `cmake` and `nasm` are missing, and installing them needs sudo. The `dev-fast` build is still running, so it is not yet known whether they are required.

## 8. Decisions (second round)
1. **Phase 0:** build OpenCode `d39473afce` from source and capture real traffic (`tasks/oracle.md`).
2. **Pool:** 8 live Pi processes, evicted after 10 minutes idle.
3. **Sessions:** Pi's default session directory, shared with the `pi` CLI.
4. **Pi binary:** the `pi` on `PATH`, so the bridge runs the same Pi and config as the terminal. The npm package is pinned for types only.

## 9. Execution
Agents work in parallel in Herdr tabs, one git worktree and branch per work unit, and push their own branches. The orchestrator reviews and merges to `pi`.

- **Wave 1:** `core` (server skeleton, Daisy Bloom boots), `pi` (RPC client, pool, session index), `oracle` (real-server capture). Briefs: `tasks/*.md`.
- **Wave 1 result:** all three merged.
- **State and next steps:** `HANDOFF.md`.
- **Wave 2:** `session`, `workspace`, `catalog`, `declined` (remaining `501`s) and `sidecar` (Daisy Bloom patch) merged. Briefs: `tasks/*.md`.
- **Wave 3:** `extension-ui`, `seam` (Phase 3) and `parity` (Phase 4 measurements) merged. Briefs: `tasks/_wave3-common.md` and one per unit.

## 10. Corrections from the real-server capture
Full detail: `contract/endpoints.md`. These replace the matching statements in 7.4 and 7.5.

- **Session ids:** the server makes them. Daisy Bloom sends only the directory, and creates a session as soon as a project opens. Daisy Bloom does make the message id it sends with a prompt.
- **SSE:** frames carry `location` on most events; session events are routed by `data.sessionID`. `server.connected` has `{stream}` and no `created`. Heartbeat at once, then every 15 s.
- **Prompt:** the POST answers at once with the queued inbox item; the stream follows.
- **Tools:** real OpenCode runs in Code Mode (one `execute` tool). The bridge emits Pi's real tool names instead; rendering is to be confirmed in Daisy Bloom.
- **Terminal:** Daisy Bloom uses the persistent-terminal routes and a ticketed WebSocket, not `/api/pty`.
- **Declining a feature:** real OpenCode answers RPCs with `400 RpcError rpc.unavailable`, which Daisy Bloom tolerates. `501` for plain routes is what `core` verified.
- **Polling:** `/api/info` every 10 s, automations every 30 s.
- **Capture tooling:** `tools/` holds the proxy, a scripted fake model, and scenario scripts. Captures include this machine's hostname and home path; keep the repo private or scrub them before publishing.

## 11. One repository
The fork and the bridge were merged into one public repository, `pau-aran/daisy-bloom`: the Daisy Bloom app at the root, the bridge in `bridge/`. This replaces the two-repository layout described in sections 2, 3 and 6. The reasoning there still applies to the code: bridge code stays inside `bridge/` so upstream merges touch none of it.
