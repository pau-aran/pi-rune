# pool-limits: HANDOFF known gap 3

Bridge, TypeScript. Read `tasks/_wave4-common.md` and `docs/pi-layer.md` first.

## Goal
A full Pi pool can reach ~2 GB when user Pi extensions spawn their own processes. Make the pool's memory bounded and configurable without hurting normal multi-tab use.

1. **Measure first.** With `tools/parity/perf.ts --skip-llm` (or your own script), record RSS per pooled Pi process including child processes, with the user's real extensions loaded and with none (`--no-extensions` or an empty `PI_CODING_AGENT_DIR` copy; never edit the user's Pi config). Report the numbers.
2. **Setting.** `maxProcesses` and `idleMs` become configurable from the environment (`DAISY_BLOOM_MAX_PROCESSES`, `DAISY_BLOOM_IDLE_MS`; invalid values fail at startup with a clear message). Pick a new default from your measurements and justify it in `docs/pi-layer.md`.
3. **Idle sessions.** Evicting an idle Pi must not lose anything Daisy Bloom shows: check a session that was evicted reopens with the same transcript and ids.

## You own
`src/pi/**`, `docs/pi-layer.md`, the pool construction lines in `src/runtime.ts` (other units edit other parts of that file), and `tools/parity/perf.ts`.

## Ports
Bridge on port `4312`, `RUNE_DIRS_ROOT=/tmp/daisy-bloom-pool-limits`, `PI_CODING_AGENT_SESSION_DIR=/tmp/daisy-bloom-pool-limits/pi-sessions`. Keep live model turns to the few you need (default model). Use the prebuilt Daisy Bloom only if you need to look; do not rebuild.

## Done when
- Measurements are in `docs/pi-layer.md` with how to reproduce them.
- Tests cover the env parsing and eviction at the configured limit.
- `bun run typecheck` and `bun test` pass.
