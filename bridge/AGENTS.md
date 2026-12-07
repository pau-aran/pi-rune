# daisy-bloom bridge

This folder (`bridge/`) is a bridge that serves OpenCode's `/api` to the Daisy Bloom desktop app and drives unmodified `pi --mode rpc` behind it. Read `PLAN.md` sections 2 and 7 before any work: they hold the architecture and the verified wire facts.

## Boundaries

- **Pi stays unmodified.** Spawn `piBin()` (`src/pi/download.ts`): `DAISY_BLOOM_PI_BIN`, else the user's `pi`, else Pi's latest standalone release, which the bridge downloads. Import only *types* from `@earendil-works/pi-coding-agent`.
- **Daisy Bloom is the client we must satisfy.** The app is the rest of this repository (`../apps`, `../crates`, `../features`), merged regularly from upstream. Read it to learn what Daisy Bloom sends and parses. Bridge work leaves files outside `bridge/` unchanged: every edit there is a future merge conflict.
- **The contract is `contract/opencode-openapi.json`.** `src/opencode-api.d.ts` is generated from it: regenerate with `bun run gen:api`, never hand-edit. Type every response body and event against it.
- **Unsupported features answer `501` JSON.** Daisy Bloom then hides the feature. An HTML or empty-`200` answer makes Daisy Bloom treat the server as "not OpenCode".
- **Cross-platform.** Linux is the test target, macOS and Windows must not be blocked: `node:path` for paths, argument arrays for processes.

## Working in a task branch

- Your brief is `tasks/<branch>.md`. It names the files you own. Other agents work in parallel on the rest; put anything you need from them in your final report.
- Commit in small work units and `git push` your branch after each. `main` belongs to the orchestrator.
- Done means: `bun run typecheck` and `bun test` pass, the brief's completion criteria are met, and the branch is pushed.

## Running Daisy Bloom

Binary: `../target/dev-fast/opencode-desktop` (debug build, so the dev env vars work).

- Always set `RUNE_DIRS_ROOT=/tmp/daisy-bloom-<branch>` so runs never touch the user's real profile or the real OpenCode `service.json`.
- Use only the ports your brief assigns.
- Daisy Bloom opens a real window on the user's desktop. Close every window and server you start.
- Daisy Bloom's own inspection modes (`--tree`, `--snap`, `--script`, `--fixture`) are described in `../AGENTS.md` and `../README.md`. A screenshot of a live window: `grim -g "<x>,<y> <w>x<h>" out.png` with geometry from `hyprctl clients -j`.
