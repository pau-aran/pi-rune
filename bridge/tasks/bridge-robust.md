# bridge-robust: issues seen under load in wave 5

Bridge, TypeScript. Read `tasks/_wave4-common.md` and `tasks/_wave5-common.md`.

## Issues (reported by the logo unit, bridge on `pi`, load average 30–40)
1. **Shared `projects.sqlite`.** Every bridge on the machine uses `<state>/daisy-bloom/projects.sqlite` (`src/local/projects.ts`); concurrent bridges got `SQLITE_BUSY`. Make concurrent access safe (WAL, busy timeout, short transactions, or per-instance isolation; pick what OpenCode does in `packages/core` if it applies, and cite it). A busy database must never fail a request Daisy Bloom needs at boot.
2. **Hung bridge with ~100 defunct `git` children.** Find where the bridge spawns `git` (`src/local/git.ts`, `vcs.ts`, watcher) without reaping, or runs it unbounded. Every child must be awaited; add a concurrency limit and a timeout. Reproduce it first if you can (many `vcs`/`fs` requests, a slow repo).
3. **"Pi session not found" (404) on a prompt in a fresh profile.** Reproduce: fresh `RUNE_DIRS_ROOT` and `PI_CODING_AGENT_SESSION_DIR`, create a session and prompt it at once, also with the pool at capacity and after idle eviction of a session that has no file yet (`docs/pi-layer.md`: metadata-only sessions have no file). Fix the root cause.

## You own
`src/local/**`, `src/routes/session.ts`, `src/runtime.ts`, `src/pi/**` as needed, their tests, docs.

## Ports
Bridge on `4324`, everything under `/tmp/daisy-bloom-bridge-robust` (`RUNE_DIRS_ROOT`, `XDG_STATE_HOME`, `PI_CODING_AGENT_SESSION_DIR`). Run the bridge's tests with an isolated `PI_CODING_AGENT_DIR` copy if your real profile is slow.

## Done when
Each issue: reproduction (or why not), root cause, fix, a test. `bun run typecheck` and `bun test` pass. Report.
