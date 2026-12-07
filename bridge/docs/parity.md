# Parity, performance, and upstream sync runbook

Measurements and regression checks verifying that Daisy Bloom through `bridge/` is a faithful front end for unmodified `pi` 1.7.0, and the procedure to re-verify after merging `upstream/dev`.

All scripts live in `tools/parity/`; the automated contract check lives in `src/contract.test.ts` and runs under `bun test`.

---

## 1. Contract replay (`src/contract.test.ts`)

`bun test src/contract.test.ts` replays every HTTP request (344 exchanges across all 7 recordings in `contract/capture/*.jsonl`: `boot-cold`, `boot`, `project`, `session`, `interrupt`, `model`, `workspace`) and the `GET /api/event` SSE handshake against an in-process `startBridgeServer` backed by `tools/parity/fake-pi-rpc.js` (`DAISY_BLOOM_PI_BIN`, zero network calls, ~3.1 s).

- Each endpoint's response status and recursive JSON shape (keys, value types, array element shapes, and discriminated `type` union variants) is checked against the aggregated recorded responses for that endpoint.
- Every intentional divergence (declined `501` routes, empty lists from `contract/boot-requests.md`, omitted OpenCode-only fields from `docs/translation.md`) is listed in one table (`DELIBERATE_DIFFERENCES`) in `src/contract.test.ts` with its reason.
- The test fails on **both** unexpected diffs and stale allowances that no longer trigger.

### Notable wire differences observed during replay

Beyond the documented differences in `contract/boot-requests.md` and `docs/translation.md`, replay surfaced three minor differences worth tracking:

1. **`SSE server.connected` (`src/events.ts`):** Bridge emits `{ id, created, type: "server.connected", data: {} }`, whereas OpenCode's recording omits `created` and sends `data: { stream: "<uuid>" }` (`contract/endpoints.md`). Daisy Bloom accepts both.
2. **`GET /api/session/{id}` `time.busy` (`src/runtime.ts`):** Bridge sets `time.busy` while running and replaces it with `time.idle` once settled; OpenCode retains both `time.busy` and `time.idle` on settled sessions.
3. **`POST /api/experimental/session/{id}/terminal` `foregroundProcess` (`src/local/pty.ts`):** Bridge sets `foregroundProcess` to the shell basename immediately on create (`string`), whereas OpenCode initially returns `null` until `snapshot`. Both match the schema (`string | null`).

Additionally, on a cold server (`boot-cold.jsonl`), `GET /api/project` returns `[]` until `GET /api/location` resolves a directory because `ProjectRegistry` is in-memory only; once resolved, `GET /api/project` and `GET /api/worktree` match the recorded shapes.

---

## 2. Session parity (`tools/parity/session-parity.ts`)

Reproduce:

```bash
bun tools/parity/session-parity.ts --port 4314 --root /tmp/daisy-bloom-parity
```

### Prompt and setup

Two identical temporary git repositories (`calc.py` with `add`/`sub`, `README.md`), isolated session directories, default model `pi-claude-cli/claude-opus-5-5` (`thinkingLevel: medium`), Pi `1.7.0`. Prompt:

> `In this repo, call the read tool on calc.py and call the bash tool to run "wc -l calc.py". Then briefly state the function names and line count.`

- **Direct CLI:** `pi -p --session-dir /tmp/daisy-bloom-parity/pi-sessions-direct <prompt>` (6,339 ms)
- **Bridge HTTP:** `POST /api/session` + `POST /api/session/{id}/prompt` on `127.0.0.1:4314` with `PI_CODING_AGENT_SESSION_DIR=/tmp/daisy-bloom-parity/pi-sessions`, waiting for `session.execution.succeeded` on `/api/event` (6,659 ms; 46 SSE events)

### Structural comparison of resulting Pi JSONL files

| Dimension | Standalone `pi -p` | Bridge HTTP | Match |
| --- | --- | --- | --- |
| Header `type` / `version` / `cwd` / `timestamp` | `session` / `3` / present / ISO | `session` / `3` / present / ISO | Exact |
| Session ID format | UUID (`01a23033-...`) | Client-prefixed (`ses_...`) | Expected (`docs/translation.md`) |
| Entry type sequence (8 entries) | `model_change`, `thinking_level_change`, 6× `message` | `model_change`, `thinking_level_change`, 6× `message` | Exact |
| Entry & message top-level key sets (lines 0–8) | Identical on all 9 lines | Identical on all 9 lines | Exact |
| `parentId` chain integrity | Single valid chain from `null` | Single valid chain from `null` | Exact |
| Message role sequence | `system`, `user`, `assistant`, `toolResult`, `toolResult`, `assistant` | `system`, `user`, `assistant`, `toolResult`, `toolResult`, `assistant` | Exact |
| Assistant block types per turn | `[toolCall, toolCall]`, `[text]` | `[toolCall, toolCall]`, `[text]` | Exact |
| Tool names & arguments | `read({ path: "calc.py" })`, `bash({ command: "wc -l calc.py" })` | `read({ path: "calc.py" })`, `bash({ command: "wc -l calc.py" })` | Exact |
| Tool results (`isError`, text present) | Both `false`, non-empty text | Both `false`, non-empty text | Exact |
| Adjacent files in session dir | None | `<session>.jsonl.rune-ids.json` | Expected (`docs/translation.md`) |

**Bridge HTTP projection check (`GET /api/session/{id}/message?order=asc`):** Projected `["user", "assistant", "assistant", "idle"]` with tools `["read", "bash"]`. Pi's `.jsonl` file itself is never modified by the bridge — only the adjacent `.rune-ids.json` alias map is written next to it, so the session stays directly resumable by standalone `pi`.

---

## 3. Performance (`tools/parity/perf.ts`)

Reproduce:

```bash
bun tools/parity/perf.ts --port 4314 --root /tmp/daisy-bloom-parity/perf --runs 5
# Local-only metrics (SSE latency, cold startup, pooled memory) without LLM calls:
bun tools/parity/perf.ts --port 4314 --root /tmp/daisy-bloom-parity/perf --runs 5 --skip-llm
```

### Environment

- **Host:** Linux 7.2.5-3-omarchy, 16 CPUs, load average `1.43–2.52` during runs
- **Runtimes:** Bun `1.4.3`, Node `26.3.0`, Pi `1.7.0`
- **Model (TTFT only):** `pi-claude-cli/claude-opus-5-5:medium`, prompt `"Reply with the single word OK."`

### Verdicts and summary

1. **Warm TTFT (bridge vs direct Pi RPC): no measurable difference.** Median **1,317 ms** through bridge vs **1,475 ms** direct (5 interleaved A/B runs per side, 0 errors); the gap is smaller than run-to-run provider spread (187–317 ms). **Limiter:** upstream model/network latency (>99.9% of TTFT).
2. **Cold draft-session startup:** First prompt on an unspawned draft session pays Pi startup latency — **1,485 ms** median via `PATH` `pi` (range 1,481–3,929 ms) vs **446 ms** bare (`--no-extensions`, range 440–452 ms). **Limiter:** loading global user Pi extensions (~986 ms) plus the `mise` launcher shim (~53 ms steady-state).
3. **Memory per pooled Pi slot:** Bridge alone uses **~47 MB RSS / ~45 MB PSS** (flat from 1 to 8 slots). Each pooled slot uses **54 MB PSS** bare (`--no-extensions`, **441 MB PSS** for 8 slots) or **166 MB PSS** for `pi` with user extensions, rising to **1,953 MB PSS (1.95 GB)** at 8 slots when installed extensions spawn per-instance child sidecars. **Limiter:** per-process JS heap plus extension child processes.
4. **SSE forwarding latency (Pi stdout → `/api/event`):** **0.30 ms median** (range **0.11–1.38 ms**, p95 **0.61 ms**, p99 **0.98 ms** across 5 runs × 100 events, 0 errors), or **~0.02%** of warm TTFT. **Limiter:** kernel pipe read, Bun event loop wake, JSON re-serialization, and loopback TCP write.

### 3.1 Time to first token (interleaved A/B, warm process, fresh session)

Both sides started from an already-ready, zero-history Pi process (`POST /api/session/{id}/model` pre-warmed the bridge slot with the same active model; each run used a fresh session ID and verified non-empty text + clean settle).

| Path | Runs | Errors | Median (ms) | Range (ms) | All samples (ms) |
| --- | ---: | ---: | ---: | --- | --- |
| Direct `PiRpc` (`prompt` → first content delta) | 5 | 0 | **1,474.69** | 1,267.15–1,584.36 | `1474.69, 1532.15, 1584.36, 1267.15, 1295.18` |
| Bridge HTTP+SSE (`POST /prompt` → first `*.delta` / `step.first-token`) | 5 | 0 | **1,316.97** | 1,293.49–1,480.09 | `1395.13, 1308.32, 1480.09, 1316.97, 1293.49` |

### 3.2 Cold Pi startup latency (`PiRpc.spawn` → `ready`, zero LLM calls)

Because `POST /api/session` creates a draft without spawning Pi (`docs/translation.md`), a cold draft session's first prompt adds this startup cost before sending `prompt` (subsequent turns and model-switched sessions hit the warm pool). Interleaved after one untimed warmup run:

| Configuration | Runs | Errors | Median (ms) | Range (ms) | All samples (ms) |
| --- | ---: | ---: | ---: | --- | --- |
| `pi` on `PATH` (launcher shim + user extensions) | 5 | 0 | **1,485.11** | 1,480.78–3,928.67 | `3928.67, 1485.11, 1483.87, 1488.43, 1480.78` |
| Direct `pi` binary (no shim, with user extensions) | 5 | 0 | **1,432.29** | 1,406.31–2,111.36 | `2111.36, 1434.17, 1406.31, 1424.21, 1432.29` |
| Direct `pi --no-extensions` (runtime only) | 5 | 0 | **446.19** | 439.97–451.71 | `446.19, 447.30, 439.97, 444.23, 451.71` |

### 3.3 Memory per pooled Pi process (Linux `/proc/<pid>/status` & `smaps_rollup`)

Measured with `PiProcessPool({ maxProcesses: 8 })` at pool sizes 1, 2, 4, and 8. PSS (Proportional Set Size) divides shared read-only pages (Node/V8 binary, shared libraries) across processes and reflects actual incremental RAM consumption.

**Bridge process alone (Bun):** `47.3 MB RSS / 44.7 MB PSS` baseline; `47.5–48.4 MB RSS` at 8 pooled slots.

| Mode | Pool size | Slots / Total procs | `pi` proc RSS median (range) | `pi` proc PSS median (range) | Slot subtree PSS median (range) | Total pool PSS |
| --- | ---: | ---: | --- | --- | --- | ---: |
| Bare (`--no-extensions`) | 1 | 1 / 1 | 89.3 MB | 65.2 MB | 65.2 MB | **65.2 MB** |
| Bare (`--no-extensions`) | 2 | 2 / 2 | 89.3 MB (89.3–89.4) | 62.5 MB (62.4–62.6) | 62.5 MB (62.4–62.6) | **125.0 MB** |
| Bare (`--no-extensions`) | 4 | 4 / 4 | 88.7 MB (85.8–89.8) | 59.0 MB (56.3–60.2) | 59.0 MB (56.3–60.2) | **234.4 MB** |
| Bare (`--no-extensions`) | 8 | 8 / 8 | **86.3 MB** (85.9–89.5) | **54.3 MB** (54.1–57.9) | **54.3 MB** (54.1–57.9) | **440.6 MB** |
| Default (user extensions) | 1 | 1 / 4 | 220.0 MB | 186.7 MB | 377.6 MB | **377.6 MB** |
| Default (user extensions) | 2 | 2 / 6 | 220.2 MB (217.7–222.8) | 183.1 MB (180.8–185.4) | 339.7 MB (290.5–388.8) | **679.3 MB** |
| Default (user extensions) | 4 | 4 / 10 | 218.4 MB (213.0–228.8) | 177.5 MB (172.3–187.8) | 317.8 MB (181.6–423.2) | **1,240.3 MB** |
| Default (user extensions) | 8 | 8 / 15 | **209.8 MB** (208.5–219.1) | **165.8 MB** (164.3–175.4) | **165.8 MB** (164.3–489.2) | **1,953.1 MB** |

Notes:
- User extensions that spawn out-of-process sidecars (for example, `pi-antigravity-acp` spawning a Node helper + `agy_acp_server`) multiply with the pool size. Lowering `maxProcesses` or idle eviction timeout is the main lever on memory-constrained machines.
- Shutdown verification: `pool.close()` terminated every `pi` process and every extension child subprocess with `0` leaked processes.

### 3.4 SSE latency (Pi stdout event → `/api/event` frame)

Measured with `DAISY_BLOOM_PI_BIN=tools/parity/fake-pi-rpc.js` embedding cross-process aligned `performance.timeOrigin + performance.now()` timestamps in every `text_delta` payload (after 1 warm-up run of 20 events). Every frame's sequence index and non-negative timestamp delta was verified.

| Workload | Runs × Events | Errors | Median (ms) | p95 (ms) | p99 (ms) | Range (ms) | Per-run medians (ms) |
| --- | --- | ---: | ---: | ---: | ---: | --- | --- |
| Paced (`2 ms` interval) | 5 × 100 (500) | 0 | **0.30** | 0.61 | 0.98 | 0.11–1.38 | `0.39, 0.32, 0.30, 0.22, 0.30` |
| Unpaced burst (`0 ms` interval) | 1 × 200 (200) | 0 | **0.23** | 0.50 | 0.60 | 0.10–0.63 | `0.23` |

---

## 4. Upstream sync runbook

Run these steps after merging `upstream/dev` (`anomalyco/opencode-rune`) into `pi`.

### Step 1: Merge upstream and verify Daisy Bloom

From the repository root:

```bash
git fetch upstream dev
git merge upstream/dev

# Rebuild the dev-fast debug binary used by bridge captures and local checks
export PATH="$HOME/.cargo/bin:$PATH"
cargo build --profile dev-fast -p opencode-desktop --no-default-features --features knobs,mcp

# Run Daisy Bloom's repo guardrails (must exit 0)
scripts/guardrails.sh
```

### Step 2: Sync the vendored OpenAPI contract

Check the new OpenCode commit in `docs/upstream-sync/ledger.md` (line `Upstream origin/dev audited: ... -> <rev>`). If it changed from `bridge/contract/OPENCODE_REV`:

```bash
# Update your local OpenCode reference checkout (default ~/dev/refs/anomalyco_opencode)
git -C ~/dev/refs/anomalyco_opencode fetch origin
git -C ~/dev/refs/anomalyco_opencode checkout <new-rev>

# Vendor the updated OpenAPI spec and record the rev
cp ~/dev/refs/anomalyco_opencode/packages/protocol/openapi.json bridge/contract/opencode-openapi.json
printf '%s\n' '<full-40-char-sha>' > bridge/contract/OPENCODE_REV

# Regenerate TypeScript types and verify bridge compilation + tests
cd bridge
bun run gen:api
bun run typecheck
bun test
```

Inspect `git diff bridge/contract/opencode-openapi.json` and `git diff bridge/src/opencode-api.d.ts` for new or changed endpoints, schemas, and `V2Event` variants. Fix any typecheck failures in `bridge/src/`.

### Step 3: Re-record traffic with `tools/capture.sh`

Re-record whenever Daisy Bloom's client (`crates/opencode-kit`, `apps/desktop`, `features/*`, `plugins/*`) changed endpoints, query parameters, request bodies, or boot sequence.

Open two terminals (or background processes) for the oracle stack:

```bash
# Terminal 1: scripted fake LLM on :4322
cd bridge
bun tools/fake-llm.ts

# Terminal 2: real OpenCode server at the new rev on :4320 (isolated under /tmp/daisy-bloom-oracle)
cd bridge
rm -rf /tmp/daisy-bloom-oracle
tools/oracle-server.sh
```

Wait until model discovery finishes (`curl -s -u opencode:oracle http://127.0.0.1:4320/api/agent | grep scripted`). Then record all 7 scenarios in order (`boot-cold` must run before any project exists; `scratch` and `fresh` are seeded as needed):

```bash
cd bridge
# 1. Cold boot (empty server state)
tools/capture.sh boot-cold

# 2. Seed scratch repo + fresh dir, then record remaining scenarios
tools/scratch-repo.sh /tmp/daisy-bloom-oracle/scratch
rm -rf /tmp/daisy-bloom-oracle/fresh && mkdir -p /tmp/daisy-bloom-oracle/fresh
tools/capture.sh project
tools/capture.sh session
tools/capture.sh interrupt
tools/capture.sh model
tools/capture.sh workspace
tools/capture.sh boot
```

Stop `tools/oracle-server.sh` and `tools/fake-llm.ts` when finished.

### Step 4: Scrub, diff, and re-run contract replay

Before committing any re-recorded files under `contract/capture/`:

```bash
cd bridge

# Verify no personal home path or real hostname leaked into captures
rg -n "$(hostname)|$HOME" contract/capture/ || true

# Compare endpoint and event inventory before vs after
bun tools/summarize-capture.ts > /tmp/daisy-bloom-new-inventory.md
git show HEAD:bridge/contract/endpoints.md | head -n 1  # compare against endpoints.md
git diff --stat contract/capture/

# Run the contract replay test against the new recordings
bun run typecheck
bun test
```

Any new endpoint, status code, or response key in the new recordings will fail `src/contract.test.ts` with the exact `[kind] endpoint path` diff:
- If the bridge should implement it, add the route/field in `bridge/src/`.
- If Pi intentionally declines or omits it, verify Daisy Bloom's client handling, document it in `contract/boot-requests.md` or `docs/translation.md`, and add one row to `DELIBERATE_DIFFERENCES` in `src/contract.test.ts`.
- If a previously deliberate difference no longer occurs, `staleAllowances` will fail so you remember to remove the obsolete row.

### Step 5: Spot-check session parity and performance (optional on routine syncs)

```bash
cd bridge
bun tools/parity/session-parity.ts --port 4314 --root /tmp/daisy-bloom-parity
bun tools/parity/perf.ts --port 4314 --root /tmp/daisy-bloom-parity/perf --runs 5 --skip-llm
```
