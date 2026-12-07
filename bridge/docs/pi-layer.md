# Pi process layer

Import from `src/pi/index.ts`. The layer has no HTTP or OpenCode dependencies.

- **`PiProcessPool(options?)`** owns the children. `await pool.acquire(sessionId, cwd)` returns a ready `PiRpc`, reusing the process for that ID or resuming its file. Use the session's project directory and don't send commands that switch the process to a different session ID. At capacity (default **4**), the least-recently-used idle Pi is closed before spawning another (one acquired or settled in the last second is kept, so its caller can send its first command). When every Pi is busy, `acquire` waits in a first-come, first-served line; `acquire(sessionId, cwd, signal)` leaves the line when `signal` aborts, and `close()` ends every wait with `PiPoolClosedError`. The runtime holds a queued prompt in its `starting` phase, so Daisy Bloom sees the session busy, and an interrupt aborts the wait. Idle children close after **5 minutes** (`300_000` ms) by default. Configure `maxProcesses`, `idleMs`, and `sessionDir` in the constructor, or override the defaults from the environment via `DAISY_BLOOM_MAX_PROCESSES` (positive integer) and `DAISY_BLOOM_IDLE_MS` (integer in `1..2147483647` ms); constructor options take precedence, and invalid environment values fail immediately at startup with a `RangeError`. The resolved limits are exposed as `pool.maxProcesses` and `pool.idleMs`. Set the `onEvent(sessionId, event, rpc)` constructor option to receive events even during startup. Call `await pool.close()` to close all children.
- **`PiRpc.spawn({ cwd, args?, bin?, env?, shutdownGraceMs?, onEvent? })`** starts one process. It defaults to `piBin()` (`download.ts`): `DAISY_BLOOM_PI_BIN`, the user's `pi`, else the downloaded latest release. On Windows, a native executable or an explicit Pi CLI `.js` path works without a command shell; for a `.cmd`-only install, point the override at the installed package's `dist/bundle/cli.js` and keep `node` on `PATH`. `await rpc.ready` gives the initial `get_state` (15-second startup deadline). `rpc.request(command)` resolves to the typed successful response or rejects with `PiRpcCommandError` or `PiProcessError`. `rpc.onEvent(listener)` subscribes to session events and extension UI requests; use `rpc.sendExtensionUIResponse(response)` with the dialog ID to reply. Event listeners run synchronously and must not throw. `rpc.close()` sends EOF and waits for exit, force-killing if needed after the grace period (default **5 seconds**); it returns the same promise as `rpc.exited`, which resolves to `undefined` for clean requested shutdown or `PiProcessError` with stderr and exit status. Stderr is diagnostic data, not a user-facing error message.
- **`PiSessionIndex(options?)`** (also `pool.sessions`) reads existing files without starting Pi. `list(cwd?)` returns summaries newest first; omit `cwd` to scan the active override for the bridge's cwd or all default buckets. `find(id, cwd?)` returns the exact session file path. `sessionDirectory(cwd)` exposes the effective directory. Precedence: `sessionDir` (`--session-dir`) → `PI_CODING_AGENT_SESSION_DIR` → project `sessionDir` → agent `sessionDir` → the cwd's default bucket under `sessions/`. Set `PI_CODING_AGENT_DIR` in `env` to select the Pi profile. File bodies are cached by path, mtime and size; last activity is the latest user/assistant timestamp, falling back to the creation timestamp.

## Pool limits and memory measurements

Reproduce on Linux (from `bridge/`, no LLM calls):

```sh
bun tools/parity/perf.ts --only-memory --port 4312 --root /tmp/daisy-bloom-pool-limits/perf
# Or include SSE latency and cold startup:
bun tools/parity/perf.ts --skip-llm --port 4312 --root /tmp/daisy-bloom-pool-limits/perf
```

Measured on Linux `6.18.33.2-microsoft-standard-WSL2` (22 CPUs, Bun `1.4.5`, Node `26.3.0`, Pi `1.7.0`), with `0 MB` swap, `0` unexpected exits, and `0` leaked child processes after `pool.close()`. Bridge process baseline: **46–48 MB RSS / ~45 MB PSS** (flat from 1 to 8 slots). A single slot with an empty `PI_CODING_AGENT_DIR` measured **112.1 MB RSS / 68.6 MB PSS**, matching `--no-extensions`.

| Mode | Pool size | Slots / Total procs | `pi` proc RSS median (range) | Slot subtree RSS median (range) | Total pool RSS | Total pool PSS |
| --- | ---: | ---: | --- | --- | ---: | ---: |
| Bare (`--no-extensions`) | 1 | 1 / 1 | 121.9 MB | 121.9 MB | **121.9 MB** | **74.6 MB** |
| Bare (`--no-extensions`) | 2 | 2 / 2 | 122.3 MB (120.3–124.4) | 122.3 MB (120.3–124.4) | **244.7 MB** | **145.3 MB** |
| Bare (`--no-extensions`) | 3 | 3 / 3 | 122.6 MB (121.8–124.4) | 122.6 MB (121.8–124.4) | **368.7 MB** | **215.5 MB** |
| Bare (`--no-extensions`) | 4 | 4 / 4 | 123.5 MB (122.6–125.5) | 123.5 MB (122.6–125.5) | **495.1 MB** | **289.2 MB** |
| Bare (`--no-extensions`) | 8 | 8 / 8 | 124.9 MB (121.9–126.2) | 124.9 MB (121.9–126.2) | **995.3 MB** | **564.2 MB** |
| Default (user extensions) | 1 | 1 / 5 | 258.1 MB | 437.4 MB | **437.4 MB** | **334.2 MB** |
| Default (user extensions) | 2 | 2 / 7 | 262.5 MB (258.6–266.4) | 554.3 MB (507.0–601.5) | **1,108.6 MB** | **835.9 MB** |
| Default (user extensions) | 3 | 3 / 7 | 263.7 MB (258.0–267.6) | 267.6 MB (263.7–478.6) | **1,009.9 MB** | **787.9 MB** |
| Default (user extensions) | 4 | 4 / 21 | 263.8 MB (184.3–266.6) | 328.3 MB (184.3–928.5) | **1,769.4 MB** | **1,240.4 MB** |
| Default (user extensions) | 8 | 8 / 13 | 168.9 MB (167.3–260.7) | 168.9 MB (167.3–476.2) | **1,954.0 MB** | **1,470.0 MB** |

Notes on extension memory and default choice:

- **Why slots vary with extensions:** Without extensions, each slot is one Node/Pi process at ~122–125 MB RSS (~71–75 MB PSS). With the user's extensions loaded, each `pi` process uses ~258–272 MB RSS warm (~168 MB RSS after idle GC), and extension startup/provider helpers (e.g., `node`, `agy_acp_server`, `claude`) temporarily push a slot subtree to **437–616 MB RSS** (up to ~928 MB when multiple helpers overlap) before settling. Earlier native-Linux runs (`docs/parity.md`) similarly hit **1,953 MB PSS** at 8 slots when extension sidecars stayed resident, and a full 8-slot pool can reach **~2.0 GB PSS / ~2.9 GB RSS**.
- **Why default `maxProcesses = 4`:** Cuts steady-state and peak pool memory roughly in half versus 8 slots (495 MB RSS / 289 MB PSS bare; ~1.0–1.2 GB PSS with heavy user extensions instead of ~1.5–2.0 GB PSS / ~2.0–2.9 GB RSS), while keeping 4 tabs warm so normal multi-tab switching avoids cold Pi startup (~1.5–3.5 s with extensions) and up to 4 prompts can run concurrently.
- **Why default `idleMs = 300_000` (5 minutes):** Halves idle retention time from 10 minutes so background tabs release their ~260–460 MB subtrees twice as fast (returning an idle bridge to ~47 MB RSS), while staying longer than typical code-reading or editing pauses between prompts in an active tab.
- **Tuning:** On memory-constrained machines with heavy extensions, lower the cap and idle delay (for example `DAISY_BLOOM_MAX_PROCESSES=2 DAISY_BLOOM_IDLE_MS=120000`). On machines with ample RAM and many parallel sessions, raise `DAISY_BLOOM_MAX_PROCESSES`.
- **Eviction safety:** Evicting an idle Pi (whether by `DAISY_BLOOM_IDLE_MS` or LRU eviction at `DAISY_BLOOM_MAX_PROCESSES`) preserves everything Daisy Bloom displays for persisted sessions: history and titles reload from Pi's `.jsonl`, and message IDs reload from the adjacent `.rune-ids.json`. Re-prompting an evicted session respawns Pi with `--session <path>` and keeps prior turn IDs intact.

## Pi 1.7.0 observations

The tested JSONL, UI and shutdown behavior matched the RPC docs. A `prompt` can answer `started` before `agent_start`, and `agent_end` is not idle; the pool protects the process until `agent_settled`. Storage overrides hold JSONL files **directly**; only the default layout has a cwd bucket. Keep a custom storage directory separate from the agent directory: Pi's legacy migration moves JSONL files out of the agent directory root. On a new session, `get_state` supplies the future path, but metadata-only changes (like renaming) do not create the file. The index cannot list, and the pool cannot restore, such in-memory state after eviction until a user or assistant message is written.
