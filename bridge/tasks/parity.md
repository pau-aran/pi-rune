# parity: the bridge matches the Pi CLI and its own recordings

Read `tasks/_wave3-common.md` first. This is the measuring part of `PLAN.md` Phase 4.

## Goal
Evidence that Daisy Bloom through the bridge is a faithful front end for Pi, and a cheap check that catches regressions after an upstream sync.

## You own
`tools/parity/**` (new), `docs/parity.md` (new), and `src/contract.test.ts` (new). You change no runtime code: report bugs you find with a reproduction, for the orchestrator to assign.

## Build
1. **Contract replay:** a test that replays the requests in `contract/capture/*.jsonl` that the bridge serves and checks each response's status and shape (keys and types, not values) against the recording. Deliberate differences (`contract/boot-requests.md`, `docs/translation.md`) are listed in one table in the test, each with its reason.
2. **Session parity:** the same prompt, with tool calls, run once in `pi` (print or RPC mode) and once through the bridge (HTTP, no Daisy Bloom window needed). Compare the two session JSONL files structurally: entry types, roles, tool names and arguments. Write the result in `docs/parity.md`.
3. **Performance:** time to first token through the bridge against Pi directly, memory per pooled Pi process, and SSE latency from a Pi event to the frame on `/api/event`. Use the `benchmark-checklist` skill if available; repeat runs and report spread.
4. **Sync runbook:** in `docs/parity.md`, the steps to run after merging upstream (rebuild, `scripts/guardrails.sh`, `bun test`, re-record with `tools/capture.sh`, diff against `contract/capture/`).

## Ports
Bridge on port `4314`, `PI_CODING_AGENT_SESSION_DIR=/tmp/daisy-bloom-parity/pi-sessions`.

## Done when
- `bun test` includes the replay test and passes; `bun run typecheck` passes.
- `docs/parity.md` has the parity result, the numbers with spread, and the runbook.
- The branch is pushed. Report every mismatch you found.
