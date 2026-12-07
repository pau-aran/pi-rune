# remote-ssh: register a remote machine from the app

Repo root. Read `AGENTS.md` (repo root and `bridge/`), `bridge/HANDOFF.md`, `bridge/docs/prune.md` (Plugins table) and `bridge/tasks/bridge-bin.md`.

## Goal
Settings › Servers › Add server offers "Add SSH server": the user types `user@host` (or an `ssh` command), and the app starts the **Daisy Bloom bridge** on that host, tunnels to it, and shows it as a server whose sessions, folders and terminals are the remote machine's.

## Starting point
- `plugins/ssh` (about 2,100 lines) is upstream's plugin for this. It has the dialog, the state machine (`machine.js`), the tunnel and the Settings row. It is switched off in `plugins/daisy-bloom-skip.txt` because its host scripts (`command.js`: find, install, start, read registration) are for the OpenCode CLI.
- The bridge's managed mode: `bun run src/index.ts serve --service` picks a port, generates a password and writes `service.json` under `$XDG_STATE_HOME/opencode/` (`bridge/src/index.ts`). That registration is what the plugin should read on the host.
- An added server that is not the app's own loopback port already has remote files (`server_for` in `apps/desktop/src/workspace/servers/runtime.rs`).

## Work units (commit and push each one as it is done)
1. **Decide how the bridge gets onto the host and write it down** in `bridge/docs/remote-ssh.md`: what must already be installed there (bun, Pi), where the bridge comes from, how its version is matched to the app's. Pick the smallest thing that works; ask the user only if two options differ in what the user must do.
2. **Host scripts:** make the plugin find, start and read the registration of the Daisy Bloom bridge instead of the OpenCode CLI. Keep the state machine's states and transitions; change the effects.
3. **Re-enable:** take `ssh` out of `plugins/daisy-bloom-skip.txt`; user-facing text says Daisy Bloom / Pi, not OpenCode.
4. **End to end:** against `ssh localhost` (or another host you can reach without the user's keys being changed): add the server, list a remote folder, run a prompt, open a terminal tab. Say plainly what you could not run.

`wsl` is out of scope; note in your report what of this it could reuse.

## Rules
- Worktree `~/dev/stack/daisy-bloom-wt/remote-ssh`, branch `feat/remote-ssh`. `git push -u origin feat/remote-ssh` after every work unit. Never push `main`. Do not change git config.
- Never use the user's real profile or touch their running Daisy Bloom: `RUNE_DIRS_ROOT=/tmp/daisy-bloom-remote-ssh`, `XDG_STATE_HOME=/tmp/daisy-bloom-remote-ssh/state`, and an isolated `PI_CODING_AGENT_DIR` for anything that writes Pi config. Do not edit `~/.ssh` or install anything on a machine without asking.
- Daisy Bloom's own behaviour goes in fork-owned files where possible; mark upstream sites you touch with a `Daisy Bloom:` comment and count upstream lines changed.
- No tests outside `bridge/` (root `AGENTS.md`). Explicit state machines.

## Done when
`scripts/guardrails.sh` passes; for bridge changes `bun run typecheck && bun test` in `bridge/`; `cargo check -p opencode-desktop` builds. Final report: commits, what you verified and how, what you could not verify, upstream lines changed.
