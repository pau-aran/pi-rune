# What Daisy Bloom asks of an OpenCode server (captured)

Ground truth for the bridge: the requests Daisy Bloom made and the answers a real OpenCode server gave, in seven scenarios. The raw traffic is in `contract/capture/<scenario>.jsonl`. Read this file first, then the JSONL for exact bodies.

## How it was captured

- **Server:** OpenCode from source at `d39473afce` (`~/dev/refs/anomalyco_opencode`, the rev in `OPENCODE_REV`), run by `tools/oracle-server.sh` as `bun run --cwd packages/cli src/index.ts serve --hostname 127.0.0.1 --port 4320`, with `XDG_*` and `HOME` under `/tmp/daisy-bloom-oracle`. `GET /api/info` answers `version: "local"`.
- **Model:** the free OpenCode models were exhausted for the day (`provider.free-limit`, HTTP 429), and no other credentials were used. So `tools/fake-llm.ts` (port 4322) plays a scripted model behind an LM Studio-shaped OpenAI-compatible API. The server's global config makes it provider `lmstudio`, model `scripted`, and the `build` agent's model. **Only the model is fake: every request, response and event below came from the real server.** The script answers a prompt with reasoning, a sentence and one tool call that reads `calc.py`, then a final answer. A prompt that contains "slow" streams 300 words, 150 ms apart.
- **Proxy:** `tools/capture-proxy.ts` (port 4321) forwards to the server and writes one JSON line per HTTP exchange (`reqMs` = request in, `ms` = response logged), per SSE frame and per WebSocket message. `Authorization`, cookies and string fields named like credentials (`password`, `token`, `apiKey`, `key`, ...) are `[redacted]`.
- **Client:** Daisy Bloom `target/dev-fast/opencode-desktop` (debug build), driven by `tools/capture.sh <scenario>`: `--realtime --script tools/scenarios/<scenario>.json --harness-writes --server http://127.0.0.1:4321`, `OPENCODE_SERVER_PASSWORD=oracle`, and a fresh `RUNE_DIRS_ROOT` every run. A plain headless `--script` run never writes to the server, so it cannot send a prompt; `--harness-writes` (honoured only with `RUNE_DIRS_ROOT`) makes it behave as a window. No real window was opened.
- **Repos:** `tools/scratch-repo.sh <dir>` makes a git repo with one commit and an uncommitted edit to `calc.py`. `scratch` is used by most scenarios, `fresh` is remade before `project` so that OpenCode sees a new project.

Reproduce: start `bun tools/fake-llm.ts` and `tools/oracle-server.sh`, wait until `GET /api/agent` shows `build.model` (model discovery takes a few seconds after start), then `tools/capture.sh <scenario>`. `bun tools/summarize-capture.ts` prints the endpoint and event inventory from the captures.

## Scenarios

| Scenario | What Daisy Bloom did | Status |
|---|---|---|
| `boot-cold` | First launch against an empty server state: draft screen on Daisy Bloom's own `Documents/Default Project`. | captured |
| `boot` | Same launch, server already has projects and sessions (Daisy Bloom also prefetches the recent sessions' messages). | captured |
| `project` | Project switcher → "Open project" → folder dialog → `/tmp/daisy-bloom-oracle/fresh`. Daisy Bloom opens a new session there at once. | captured |
| `session` | Open `scratch`, type a prompt, Enter. One `execute` tool call (Code Mode `tools.read`), streamed to completion. | captured |
| `interrupt` | Open `scratch`, send a "slow" prompt, press the stop button after about 5 s. | captured |
| `model` | Pick `opencode/deepseek-v4.1-flash-free`, effort `high`, send a prompt. The switch is captured; the turn fails with `provider.free-limit` (a real provider error path). | captured |
| `workspace` | Side panel: file tree, open `calc.py`, "Files Changed" (diff), a terminal tab running `echo hi`. | captured |

Blocked: nothing. A turn against a real paid model was not captured (no credentials); the scripted model covers the server's side of the turn.

## Wire facts the OpenAPI schema does not say

### Transport
- Every HTTP request carries `Authorization: Basic base64("opencode:<password>")`; Daisy Bloom's user agent is `ureq/3.5.0`. The terminal WebSocket carries no `Authorization`: it authenticates with a one-use `ticket` query parameter.
- `GET /api/event` is opened once per Daisy Bloom process, with `Accept: text/event-stream` and no query. It stays open for the whole run.
- `GET /api/info` is polled every 10 s; `GET /api/experimental/automation` every 30 s.
- Directory scoping is the query parameter `location[directory]=<abs path>` (not a header). Calls without it use the server's own working directory (`packages/cli` here).

### Response envelopes (observed)
- **Bare JSON, no envelope:** `GET /api/info`, `GET /api/location` (`{directory, project:{id,directory,canonical}}`), `GET /api/project` (array), `GET /api/config` (array of config entries), `GET /api/worktree` (array of `{directory}`).
- **`{location, data}`:** `agent`, `command`, `model`, `provider`, `integration`, `plugin`, `shell`, `vcs`, `vcs/diff`, `fs/list`, `experimental/flag`, `experimental/usage/limits`. `location.directory` echoes the resolved directory.
- **`{data}`:** `session/{id}`, `session/{id}/inbox|form|permission`, `session/active` (`{}` when nothing runs), `experimental/job`, `experimental/automation`, terminal and PTY routes, `POST /api/session`, `POST .../prompt`.
- **`{data, cursor:{previous,next}}`:** `GET /api/session`, `GET /api/session/{id}/message`. Cursors are opaque base64url JSON.
- **Other:** `POST .../interrupt` → `{interrupted: true}`; `POST .../model` and `POST /api/experimental/fs/watch` → `204` with no body; `POST /api/rpc/<id>/<method>` → `{output: ...}` or `{}`; `GET /api/fs/read/<path>` → raw bytes, `application/octet-stream`.
- **RPC errors:** `400 {"_tag":"RpcError","type":"rpc.unavailable","message":"RPC is unavailable: experimental.browser"}` and `400 {..."type":"rpc.invalid_input"...}`. Daisy Bloom tolerates both and carries on: an "unavailable" answer is a ready-made way for the bridge to decline an RPC.

### SSE frames
- Each frame is one `data: {json}` line plus a blank line. The JSON is `{id:"evt_…", created, type, location?, data, durable?}`.
- The first frame is `server.connected` with `{stream:"<uuid>"}` and **no** `created`, `location` or `durable`. A `: heartbeat` comment follows at once, then one every 15 s.
- `location: {directory}` is on most events, including the catalogue `*.updated` burst and `project.updated`. It is **absent** on `server.connected`, `worktree.resolved`, `persistent-pty.added`, `session.execution.started|succeeded|interrupted|failed`, `session.model.selected` and `session.usage.updated`. Route session events by `data.sessionID`, not by `location`.
- `durable: {aggregateID, seq, version:1}` is on lifecycle events; deltas, `session.usage.updated`, `session.tool.progress` and `experimental.job.updated` are not durable. `seq` counts per aggregate (session ID, or project ID for `worktree.resolved`) from 0, and **can skip numbers on the wire** (seq 9 never arrived in `session`): do not wait for a gap to fill.
- Events of all sessions and directories share the one stream.

### Sessions and prompts
- `POST /api/session` body is only `{location:{directory}}`. Daisy Bloom did **not** send an ID: the server makes `ses_…`. Opening a project creates a session at once, before any prompt.
- Later Daisy Bloom (`opencode-kit` `client.rs` `start_as`) sends `{id, location, agent?, model?}` with its own `ses_` ID and prompts that ID right after the reply. The bridge creates the draft under that ID (a known ID is returned unchanged, as in OpenCode). It records `model` on the session (`Session.Info.model`, `session.created`) as OpenCode does and applies it, with the variant as Pi's thinking level, when the session's Pi is first acquired (the first prompt or a model switch). Pi has one agent, `pi`, so `agent` needs no switch.
- Opening a project is just `GET /api/location?location[directory]=<dir>`: a directory the server has not seen becomes a project there and then (`worktree.resolved` and `project.updated` arrive before the response).
- `POST /api/session/{id}/prompt` body is `{text, id:"msg_…"}` (client-made message ID), plus `metadata.model {providerID, modelID, variant}` when the model was picked in the composer. It answers within ~10 ms with the inbox item `{data:{id, sessionID, time, type:"user", payload:{text,...}, delivery:"steer"}}`, **before** `session.inbox.enqueued` reaches the stream (about 60 ms later). Daisy Bloom shows the prompt optimistically.
- A model or effort pick is sent only when the prompt goes out: `POST /api/session/{id}/model` `{model:{id, providerID, variant}}` → `204`, then the prompt. `session.model.selected` arrives before the prompt's response.
- Daisy Bloom reloads messages during a turn: `GET .../message?limit=12&order=desc` shortly after `step.started` (then a page with `limit=68&cursor=…`), again at the second step's start, and `GET /api/session/{id}` after the run ends. Message reads carry `X-OpenCode-Capabilities: experimental-media-uri`.
- A user message in `GET .../message` is `{id, time:{created}, type:"user", text}`: `text` is top level, not under `payload`. An assistant message has `content[]` of `reasoning` / `text` / `tool` parts, `snapshot`, `finish`, `rawFinish`, `cost`, `tokens`, and `time.{created, firstToken, streamed, completed}`. A failed run adds an `{type:"idle", outcome:"failed", error}` entry.
- The session title comes from a separate model call. Its `session.renamed` and a `session.usage.updated` arrive in the first ~100 ms of the turn, before any text delta, and they count toward the session's usage.
- **Code Mode is on** (`GET /api/experimental/flag` → `{full_codemode:true}`): the model sees only `question`, `skill`, `subagent` and `execute`; file reads and shell run as JavaScript inside one `execute` call. The tool events therefore name `execute`; the inner calls appear only in `session.tool.progress` `metadata.toolCalls[]` and in the final message's tool `state.metadata`. `session.tool.called` has `executed:false`.
- Interrupt: `POST /api/session/{id}/interrupt?resume=true` → `{interrupted:true}`. The open text part is closed (`session.text.ended` with the text so far), then `session.step.failed` `{error:{type:"aborted", message:"Step interrupted"}}` and `session.execution.interrupted` `{reason:"user"}`, all within ~30 ms. No `session.step.ended`.
- Provider failure: `session.step.failed` and `session.execution.failed` carry `{type:"provider.free-limit", message, status:429, response:{body}}`. The error then appears in the message list as an `idle` entry with `retryAfterMs`.

### Opening a session view
After `POST /api/session` (or selecting a session) Daisy Bloom reads, in parallel: `session/{id}/inbox`, `session/{id}/permission`, `session/{id}/form`, `experimental/job?sessionID=…&status=running&descendants=true`, `session?parentID=…&order=desc&limit=200` (children), `shell`, `vcs`, `location`, `experimental/flag`, `plugin`, and the RPCs `opencode.goal/get` `{input:{sessionID}}`, `experimental.browser/attach` and `experimental.browser/state`. All empty lists in these captures.

### Workspace
- File tree: `GET /api/fs/list?location[directory]=…` → `{data:[{path, type:"file"|"directory"}]}`; directories end in `/` (`.git/`), top level only.
- Open file: `POST /api/experimental/fs/watch` `{path}` (sent twice) → `204`, then `GET /api/fs/read/calc.py` → raw bytes.
- Diff: `GET /api/vcs/diff?mode=working&untracked=folders` → `{data:[{file, patch, additions, deletions, status:"modified"}]}`. Daisy Bloom also reads it when the side panel opens, before "Files Changed" is chosen.
- Terminal (`/api/info` says `capabilities.persistentPty: true`): `GET /api/experimental/session/{id}/terminal` (list) → `POST` the same path `{args:[], title:"Terminal 1", env:{}, cwd, size:{cols,rows}}` → `{data:{id:"pty_persistent_…", command, status:"running", pid, ...}}` and event `persistent-pty.added` → `GET /api/experimental/persistent-pty/{pty}/snapshot` (`text`, base64 `checkpoint`) → `POST .../connect-token` with header `X-OpenCode-Ticket: 1` → `{data:{ticket, expires_in:60}}` → WebSocket `GET .../connect?ticket=…&cursor=0&attachment_id=rune-…&takeover=true&input_protocol=1`.
- On the socket the server sends JSON text frames (`attached`, `replay_complete {endOffset}`, `controller_changed`, `resized {cols,rows,generation,checkpoint}`, `title_changed`) and raw terminal output as binary frames. The client sends binary frames: byte 0 is `1` for input and `0` for a resize alone, then cols and rows as big-endian u16, then the input bytes (`crates/terminal/src/persistent_pty.rs` `frame`). Daisy Bloom builds the socket URL from its own server URL, so it went through the proxy.

## Endpoints

Rank: **boot-critical** = read before the first usable screen; **core** = needed for sessions, prompts and the workspace; **later** = used, but a decline (empty list or "unsupported") would not break a core flow; **unused-in-capture** = in the OpenAPI contract but never requested here.

| Endpoint | Rank | Scenarios | Notes beyond the schema |
|---|---|---|---|
| `GET /api/info` | boot-critical | all | First request. Polled every 10 s. `{version, pid, hostname, urls, paths:{tmp}, capabilities:{persistentPty}}`. |
| `GET /api/project` | boot-critical | all | Bare array. One of the 7 first reads, all sent within 1 ms of each other. |
| `GET /api/session?limit=120` | boot-critical | all | `{data, cursor}`. Also `?parentID=…&order=desc&limit=200` for children when a session opens. |
| `GET /api/model` | boot-critical | all | No `location`. Read again after each catalogue `*.updated` burst. `settings.apiKey` is present in the real answer. |
| `GET /api/agent` | boot-critical | all | Without and with `location[directory]`. `build` carries `model` when configured. |
| `GET /api/provider` | boot-critical | all | `{location, data}`. |
| `GET /api/session/active` | boot-critical | all | `{data:{}}` when idle. Read at boot only. |
| `GET /api/config` | boot-critical | all | Bare array of `{type:"document", path, info}` and `{type:"directory", path}`. |
| `GET /api/location` | boot-critical | all | Bare `{directory, project}`. With `location[directory]` it registers the directory as a project. |
| `GET /api/event` | boot-critical | all | SSE; see "SSE frames". Opened ~280 ms after the first request, after the first reads. |
| `GET /api/worktree?projectID=…` | core | all | Bare array of `{directory}`; `[]` for a non-git project. |
| `GET /api/vcs` | core | all | `{data:{provider:"git", branch:{current, default}}}`; `{data:{branch:{}}}` outside git. |
| `GET /api/command` | core | all | `{location, data:[{name, description}]}` (`init`, `review`, `goal`, `automation`). |
| `GET /api/shell` | core | project→ | `{location, data:[]}`. |
| `POST /api/session` | core | project→ | See "Sessions and prompts". |
| `GET /api/session/{id}` | core | session, interrupt, model | After the run ends. Has `outcome`, `time.{busy,idle}`, `title`, `permissions`. |
| `GET /api/session/{id}/message` | core | boot, session→ | `limit=12&order=desc`, then `limit=68&cursor=…`. Prefetched for recent sessions at boot. |
| `POST /api/session/{id}/prompt` | core | session, interrupt, model | See "Sessions and prompts". |
| `POST /api/session/{id}/interrupt?resume=true` | core | interrupt | `{interrupted:true}`. |
| `POST /api/session/{id}/model` | core | model | `204`. Sent just before the prompt. |
| `GET /api/session/{id}/inbox` | core | project→ | `{data:[]}`. |
| `GET /api/session/{id}/permission` | core | project→ | `{data:[]}`. |
| `GET /api/session/{id}/form` | core | project→ | `{data:[]}`. |
| `GET /api/fs/list` | core | workspace | Top level only; dirs end in `/`. |
| `GET /api/fs/read/{path}` | core | workspace | Raw bytes, `application/octet-stream`. |
| `POST /api/experimental/fs/watch` | core | workspace | `{path}` → `204`; sent twice per open. |
| `GET /api/vcs/diff?mode=working&untracked=folders` | core | workspace | `{location, data:[{file, patch, additions, deletions, status}]}`. |
| `GET /api/experimental/session/{id}/terminal` | core | workspace | `{data:[]}`. |
| `POST /api/experimental/session/{id}/terminal` | core | workspace | Creates a persistent PTY. |
| `GET /api/experimental/persistent-pty/{pty}/snapshot` | core | workspace | `{data:{info, text, checkpoint}}`. |
| `POST /api/experimental/persistent-pty/{pty}/connect-token` | core | workspace | `{data:{ticket, expires_in:60}}`. |
| `WS /api/experimental/persistent-pty/{pty}/connect` | core | workspace | Ticket auth; see "Workspace". |
| `GET /api/experimental/job?sessionID=…&status=running&descendants=true` | later | project→ | `{data:[]}`. |
| `GET /api/experimental/flag` | later | all | `{location, data:{full_codemode:true}}`. |
| `GET /api/experimental/automation` | later | all | `{data:[]}`; polled every 30 s. |
| `GET /api/experimental/usage/limits` | later | model | `{location, data:null}`. In this capture set only when the model picker opened; an earlier first-launch run also read it at boot. |
| `GET /api/experimental/session/{id}/context/usage` | later | context tab | Not in the OpenAPI contract (anomalyco/opencode#68429); shape read by `plugins/context/analyze.js` `snapshotFromServer`. `{data:{buckets, estimatedTotal, steps, window, cache, media, compacted, throughSeq, prompt:{system, tools}}}`; `?includeText=true` adds prompt and tool `text`. The bridge rebuilds Pi's context from the session file (`translate/session/context.ts`). Without it the Context tab says "requires a newer OpenCode server". |
| `GET /api/experimental/session/{id}/context/raw?includePrompt=true` | later | context tab | Same origin and source as `context/usage`; read by `fetchRawIndex` for the Raw view. `{data:{source, model, measuredPrompt, throughSeq, parts:[{index, slot, wire, role, category, title, chars, tokens, offsetTokens, ref, text?}]}}`. Message parts carry a `ref` the plugin resolves through `GET /api/session/{id}/message/{mid}`. |
| `GET /api/integration` | later | model | Long provider catalogue with auth methods; read when the model picker opened. |
| `GET /api/plugin` | later | project | `{location, data}`; read up to 3 times when a session opens. |
| `POST /api/rpc/opencode.goal/get` | later | project→ | `{input:{sessionID}}` → `{output:null}`. |
| `POST /api/rpc/experimental.browser/attach` | later | project | `{input:{sessionID, connectionID, version:4}}` → `400 rpc.unavailable`. |
| `POST /api/rpc/experimental.browser/state` | later | all | `400 rpc.invalid_input` without a session, `400 rpc.unavailable` before the session's browser attaches, `200 {}` after `rpc.experimental.browser.control` `attached`. |

`project→` means project and every later scenario that opens a project (session, interrupt, model, workspace).

**unused-in-capture** (in the contract, never requested by these flows): pairing and auth (`/api/pair`, `/auth/connect/{code}`); `POST /api/location/reload`; `GET /api/agent/{id}`; plugin GUI and updates; session `DELETE`/`PATCH`, `fork`, `agent`, `move`, `command`, `skill`, `synthetic`, `shell`, `compact`, `wait`, `revert/*`, `context`, `diff`, inbox item `DELETE`/`PATCH`, `instructions/entries`, `generate`, `log`, `background`, single message, `form` create/reply, `environment`, `view`, import/export/stats; `/api/model/default`; `experimental/generate/*` and `voice/*`; provider and integration detail and connect flows; MCP and client-MCP; credentials; `PATCH /api/project/{id}`; global `form` and `permission` lists and replies; `fs/find`, `fs/write`, `DELETE fs/watch`; `/api/skill`; the non-persistent `/api/pty/*`; persistent-pty `GET`/`PUT`/`DELETE`, `shutdown`, `handoff`, `terminal/read`; media and blobs; `experimental/browser/tunnel`; automation create/detail/pause/resume; artifacts; job cancel; machines; push; space; `POST /api/shell` and shell detail/output; `/api/reference`; worktree create/delete/refresh; `vcs/init|base|status|branch`; debug; migration; websearch; `config/shell`; `PATCH /api/experimental/config`. Daisy Bloom's code calls some of these in flows not captured (fork, rename, compact, permissions, forms, revert).

## Events

| Event | Rank | Scenarios | Notes beyond the schema |
|---|---|---|---|
| `server.connected` | boot-critical | all | First frame; no `created`/`location`/`durable`. |
| `session.created` | core | project→ | Durable seq 0. Has `slug`, `version`, `projectID`, `location`, `subpath:""`. |
| `session.permissions` | core | project→ | Seq 1, right after create: `browser` allowed. |
| `session.inbox.enqueued` / `.delivered` | core | session, interrupt, model | `item.delivery:"steer"` for a prompt to an idle session. |
| `session.execution.started` / `.succeeded` / `.interrupted` / `.failed` | core | session, interrupt, model | Bracket a run. `.interrupted` has `reason:"user"`; `.failed` has `error`. |
| `session.instructions.updated` | core | session, interrupt, model | `delta` of instruction-key → hash, at each run start. |
| `session.step.started` / `.first-token` / `.streamed` / `.ended` / `.failed` | core | session, interrupt, model | `started` has `agent`, `model`, `assistantMessageID`, `snapshot`, `started`. `first-token` follows in the same ms. `ended` has `finish`, `rawFinish`, `tokens`, `cost`, `snapshot`, `files`. |
| `session.reasoning.started` / `.delta` / `.ended` | core | session | `ordinal`, `native:{reasoningField}`. `.ended` (full `text`) can arrive late: after the text part and the tool input have started. |
| `session.text.started` / `.delta` / `.ended` | core | session, interrupt | `ordinal`; `.ended` has the full `text`. |
| `session.tool.input.started` / `.input.ended` / `.called` / `.progress` / `.success` | core | session | `id` is the provider's call ID (`call_…`). `input.ended.text` is the raw JSON string; `called.input` is parsed. Two `progress` events before `success` (`{background:true}`, then `toolCalls[]`). |
| `session.usage.updated` | core | session, interrupt | Cumulative session `cost` and `tokens`, after each step and after the title call. Not durable. |
| `session.renamed` | core | session, interrupt | From the title model call, early in the first run. |
| `session.model.selected` | core | model | After `POST .../model`. |
| `project.updated` | core | boot-cold, project, interrupt | Also when a project's `time.active` changes. |
| `worktree.resolved` | core | project | First open of a directory: `{projectID, directory, previous}`. |
| `vcs.branch.updated` | core | project | `{branch:"master"}` when a git project is first used. |
| `persistent-pty.added` | core | workspace | `{sessionID, terminal}` after terminal create. |
| `integration.updated`, `provider.updated`, `model.updated`, `agent.updated`, `reference.updated`, `command.updated`, `skill.updated`, `artifact.updated`, `websearch.updated`, `plugin.updated` | later | boot-cold, project | Always as one burst in this order, `data:{}`, when a directory's config is first loaded; Daisy Bloom re-reads `provider`, `model` and `agent` after it. |
| `experimental.job.updated` | later | session | Code Mode job `{info:{kind:"codemode", status:"completed", ...}}`. |
| `rpc.experimental.browser.control` | later | project→ | `{type:"attached", connectionID, version:4, capabilities:["tunnel.ws.v1"]}`. Not a named member of the OpenAPI event union (covered by the generic `rpc` event). |

## One prompt turn, from the prompt POST to idle

From `session.jsonl`. Times are ms after Daisy Bloom sent the prompt; `(dN)` is the durable seq. The turn has two steps: a tool call, then the answer.

1. `+0` Daisy Bloom: `POST /api/session/{id}/prompt` `{text, id:"msg_…"}`; the server answers `200` with the inbox item at `+8`.
2. `+65` `session.inbox.enqueued` (d2)
3. `+66` `session.execution.started` (d3)
4. `+66` `session.instructions.updated` (d4)
5. `+66` `session.inbox.delivered` (d5)
6. `+89` `session.step.started` (d6), first step, new `assistantMessageID`
7. `+89` `session.step.first-token` (d7)
8. `+89` `session.reasoning.started` (d8)
9. `+97` `session.usage.updated` (title call's tokens)
10. `+97` `session.renamed` (d10)
11. `+97`, `+179` Daisy Bloom: `GET .../message?limit=12&order=desc`, then `?limit=68&cursor=…`
12. `+190…+328` `session.reasoning.delta` ×2
13. `+351` `session.text.started` (d11)
14. `+452…+552` `session.text.delta` ×2
15. `+552` `session.tool.input.started` (d12) `{id, name:"execute"}`
16. `+746` `session.reasoning.ended` (d13)
17. `+747` `session.tool.input.ended` (d14)
18. `+747` `session.tool.called` (d15)
19. `+747` `session.text.ended` (d16)
20. `+747` `session.step.streamed` (d17)
21. `+747` `session.tool.progress` ×2
22. `+756` `session.tool.success` (d18)
23. `+756` `experimental.job.updated`
24. `+802` `session.step.ended` (d19) `finish:"tool-calls"`
25. `+802` `session.usage.updated`
26. `+825` `session.step.started` (d20), second step, new `assistantMessageID`
27. `+825` `session.step.first-token` (d21)
28. `+825` `session.text.started` (d22)
29. `+844` Daisy Bloom: `GET .../message?limit=12&order=desc`
30. `+925…+1174` `session.text.delta` ×3
31. `+1175` `session.text.ended` (d23)
32. `+1175` `session.step.streamed` (d24)
33. `+1196` `session.step.ended` (d25) `finish:"stop"`
34. `+1196` `session.usage.updated`
35. `+1196` `session.execution.succeeded` (d26): the session is idle
36. `+1201` Daisy Bloom: `GET /api/session/{id}`

Delta spacing follows the scripted model (about 100 ms here); server overhead between a model chunk and its event is a few ms. Lifecycle events that share a millisecond arrive in the order listed.
