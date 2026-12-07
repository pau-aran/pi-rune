# windows: build and run daisy-bloom natively on Windows

Repo root and bridge. Follow the root `AGENTS.md` and `tasks/_wave4-common.md`. Closes HANDOFF "Next 3": the terminal (`Bun.Terminal`) and `OPENCODE_DESKTOP_SIDECAR_COMMAND` were never run on Windows.

## Setup (Windows side, called from WSL)
- Call Windows tools through `powershell.exe -NoProfile -Command ...` (or `cmd.exe /c`), never from a `\\wsl.localhost` working directory.
- **Git on Windows must never use the user's work credentials.** In every Windows shell set `$env:GIT_CONFIG_GLOBAL="$env:USERPROFILE\.config\daisy-bloom\gitconfig"` and `$env:GIT_CONFIG_NOSYSTEM='1'` (no credential helper; public fetches only). Never push from Windows: commit and push only from your WSL worktree.
- Windows checkout: `git clone https://github.com/pau-aran/pi-rune.git "$env:USERPROFILE\dev\daisy-bloom-win"` with the env above, branch `windows`; pull your pushed commits into it. `CARGO_TARGET_DIR` there is its own (`$env:USERPROFILE\dev\daisy-bloom-win-target`), not the WSL one.
- The user approved: install Pi globally on Windows (`npm i -g @earendil-works/pi-coding-agent`, same 1.7.0 as WSL) and `bun upgrade` Windows Bun (now 1.3.14). Pi's Windows profile already has `auth.json`; do not edit the user's Pi config.
- **MSVC Build Tools are being installed by the user.** Check for them (`vswhere.exe` under `C:\Program Files (x86)\Microsoft Visual Studio\Installer`, `cl.exe`). Do the bridge parts first; if the tools are still missing when you need them, stop and tell the user.
- `rust-toolchain.toml` pins 1.99.1; rustup on Windows installs it automatically.

## Work
1. **Bridge on Windows:** `bun install`, `bun run typecheck`, `bun test` with Windows Bun. Fix Windows-only failures in the bridge (paths, process spawning, `Bun.Terminal`/ConPTY, line endings) in the bridge itself.
2. **Daisy Bloom on Windows:** `cargo build --profile dev-fast -p opencode-desktop --no-default-features --features knobs` in the Windows checkout. Fix only Windows build breaks in our own edits; report upstream ones.
3. **End to end:** Rune.exe with `RUNE_DIRS_ROOT` under `%USERPROFILE%\AppData\Local\Temp\daisy-bloom-windows`, the bridge as sidecar through `OPENCODE_DESKTOP_SIDECAR_COMMAND` (isolated mode, port `3084`, check it is free; `sidecar-quoting` may use it in WSL, which shares localhost) and in direct mode on port `4316`. A real prompt streams; a terminal tab opens a shell and runs a command.

## Done when
- Bridge tests pass on Windows Bun; fixes committed and pushed.
- Snapshots or screenshots you looked at show the Windows build connected, a streamed reply, and a working terminal tab.
- `docs/parity.md` (or a new section in `HANDOFF.md`'s "Things to know") says how to build and run on Windows.
- Report what works, what does not, and any upstream Windows issue.
