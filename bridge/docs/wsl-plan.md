# WSL Backend Plan (`plugins/wsl` + `daisy-bloom-bridge`)

Enable Daisy Bloom on Windows to automatically provision, launch, and supervise `daisy-bloom-bridge` inside a WSL2 distribution (such as `Ubuntu`) via the built-in **Add WSL server** flow (`plugins/wsl`), so both `pi` and the embedded terminal run natively inside Linux while the Windows `daisy-bloom.exe` UI stays native on Windows.

Related design notes: `bridge/docs/remote-ssh.md` (WSL section).

## Architecture Overview

```text
Windows host                                  WSL2 distro (e.g. Ubuntu)
┌───────────────────────────┐                 ┌──────────────────────────────────────┐
│ daisy-bloom.exe           │                 │ bash -ls                             │
│  ├─ plugins/wsl (app.js)  ├── wsl.exe ─────►│   exec ~/.daisy-bloom/wsl/<ver>/     │
│  │   spawns & kills proc  │                 │        daisy-bloom-bridge serve      │
│  │                        │  HTTP + WS      │        --hostname 0.0.0.0 --port P   │
│  └─ ServerConn::Plugin    ├────────────────►│   (OPENCODE_SERVER_PASSWORD set)     │
│     (127.0.0.1:<port>)    │  WSL2 localhost │    ├─ Pi RPC + ~/.pi/agent/*         │
│                           │  forwarding     │    └─ Linux PTY / bash/zsh/fish      │
└───────────────────────────┘                 └──────────────────────────────────────┘
```

Unlike running `wsl.exe` inside a Windows ConPTY terminal tab while keeping `daisy-bloom-bridge.exe` on Windows, running the bridge inside WSL itself gives Linux-native filesystems, Git, MCP servers, `pi` agent discovery (`~/.pi/agent/`), and native POSIX PTYs in the terminal pane.

---

## Step 1 — Worktree Isolation (Optional)

If implementing on a separate branch alongside other work:

```bash
git worktree add ../daisy-bloom-wt/wsl-bridge -b feat/wsl-bridge main
```

---

## Step 2 — Bridge Foreground Password Support

`plugins/wsl/app.js` supervises the server in the foreground via `Process.Spawn` (non-detached, so Windows' Job Object tears down `wsl.exe` when the app closes or restarts) and authenticates `/api/info` and all requests with Basic auth (`opencode:<password>`).

Currently `serveBridge` in `bridge/src/index.ts` only enables password auth when `--service` is passed (generating random bytes and writing `service.json`), ignoring `OPENCODE_SERVER_PASSWORD`.

- **`bridge/src/index.ts`**:
  - In `serveBridge`, when `service` is `false`, read `process.env.OPENCODE_SERVER_PASSWORD`: if non-empty, pass it as `password` to `startBridgeServer` (`bridge/src/server.ts`) and do **not** register `service.json` (still log `daisy-bloom listening at ...`).
  - Keep `--service` behavior unchanged (random 32-byte secret + `service.json` registration).
- **`bridge/src/server.test.ts`**:
  - Verify `serve` / `startBridgeServer` with `OPENCODE_SERVER_PASSWORD` rejects unauthenticated `/api/info` requests with `401` and accepts `Basic opencode:<password>`.

---

## Step 3 — Adapt `plugins/wsl` for `daisy-bloom-bridge`

Mirror the bridge-upload design from `plugins/ssh/` (`bridge/docs/remote-ssh.md`), while preserving the explicit state machines in `plugins/wsl/machine.js` and `plugins/wsl/dialog.js`.

### 3.1 Probe, Discovery & Install Scripts (`plugins/wsl/runtime.js`)

- Replace upstream OpenCode discovery/GitHub curl install (`DISCOVER_SCRIPT`, `installScript`) with Daisy Bloom bridge helpers matching `plugins/ssh/command.js`:
  - `binaryPath(version)` -> `$HOME/.daisy-bloom/wsl/<version>/daisy-bloom-bridge` (kept separate from `ssh/` so remote SSH and WSL installs don't collide).
  - `PROBE_SCRIPT` + `supported(platform)` for `linux-x64-baseline`, `linux-arm64`, `linux-x64-baseline-musl`, `linux-arm64-musl`.
  - `installCommand(version)` -> `sh -c '...'` that unpacks gzipped stdin (`gzip -dc`) to a temp file under `$HOME/.daisy-bloom/wsl/<version>/`, sets `0755`, validates `"$s" --version >/dev/null`, and atomically `mv`s into place.
- Fix `sidecarScript`:
  - **Remove `--log-level <level>`** from the `exec` line: `parseServeArgs` in `bridge/src/index.ts` only accepts `--service`, `--hostname`, `--port`, and `--service-file` and exits `1` on unknown flags.
  - Keep `OPENCODE_SERVER_PASSWORD`, `OPENCODE_CLIENT=desktop`, `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=true`, `XDG_STATE_HOME="$HOME/.local/state"`, `WSLENV=`, and stripping `/mnt/` from `PATH` while keeping Linux login-shell paths intact.
  - Launch with `exec ${quote(bridge)} serve --hostname 0.0.0.0 --port ${port}`.

### 3.2 Controller & Process Invocation (`plugins/wsl/app.js`)

- **`probeDistro(name)`**: check `bash` and **`gzip`** (instead of `curl`, since nothing is downloaded inside WSL).
- **`inspectCli(distro)`**: check for `binaryPath(Server.Version())` (validating `validVersion(version)` and matching `--version`) so version mismatches surface cleanly as needing install/update.
- **`installCli(distro, attempt)`**:
  1. Check `const version = Server.Version() || ""` (`validVersion`). If invalid, fail with `error.unpublished`.
  2. Run `PROBE_SCRIPT` inside the distro via `wsl(runtime.sh(runtime.PROBE_SCRIPT, distro))`; if unsupported, fail with `error.platform`.
  3. Resolve `const bridge = App.SshBridge(platform)`; if `null`, fail with `error.unpublished` (naming `platform`).
  4. Stream `bridge` via `Process.RunAsync({ program, args: runtime.inDistro(["sh", "-c", runtime.installCommand(version)], distro), stdinFile: bridge, timeout: runtime.INSTALL_TIMEOUT })` (reusing `Spec.stdin_file` in `crates/opencode-plugin-runtime/src/process/service.rs`, matching `plugins/ssh/app.js`).
  5. Re-run `inspectCli(distro)` and dispatch `cli.installed`.
- **`spawnSidecar(distro, attempt)`**:
  - Look up `binaryPath(Server.Version())` (fail cleanly if missing), pick a free port and random password, and spawn `runtime.inDistro(["bash", "-ls"], distro)` so user-installed `pi` in `~/.nvm`, `~/.local/bin`, `~/.bun/bin`, etc. is on `PATH` when the bridge spawns `pi` (keeping `set -euo pipefail` as the first line of `sidecarScript` rather than passing `-e` to the login shell).

### 3.3 State Machine, Model & Branding

- **`plugins/wsl/machine.js` & `plugins/wsl/model.js`**:
  - Rename `hasCurl` -> `hasGzip` in probe records and readiness checks (`needsCliCheck`, `ready`, `status`).
  - Keep existing explicit state machines in `machine.js` and `dialog.js` intact.
- **`plugins/wsl/locales/en.json` & `crates/opencode-i18n/brand.rs`**:
  - Update `onboarding.distroStatus.missingTools` in `en.json` (`"Missing bash, gzip"`), add `error.platform` and `error.unpublished` (matching `plugins/ssh/locales/en.json`), and keep remaining keys compatible with `brand.rs`.
  - Update `crates/opencode-i18n/brand.rs`: remove the `("plugin.wsl.", "OpenCode", "OpenCode")` bypass and map app-referring keys (`plugin.wsl.onboarding.wsl*`, `plugin.wsl.onboarding.windowsRestartRequired`) to **Daisy Bloom**, while mapping bridge/CLI keys (`plugin.wsl.onboarding.installOpencode`, `plugin.wsl.onboarding.updatingOpencode`, `plugin.wsl.onboarding.updateOpencode`, `plugin.wsl.onboarding.distroStatus.opencodeMissing`, `plugin.wsl.error.`) to **Pi** (consistent with `plugin.ssh.`).

---

## Step 4 — Re-enable Plugin & Bundle `ssh-bridges` in Windows Releases

- **`plugins/daisy-bloom-skip.txt`**: remove `wsl`.
- **`.gitlab/release/windows-x64.sh`**: add:
  ```bash
  bun run --cwd bridge ssh-bridges -- "$stage/ssh-bridges"
  ```
  directly after compiling `daisy-bloom-bridge.exe` (matching `apps/installer/scripts/package.ps1` and `package-linux.sh`). Without this, GitLab Windows release archives omit `ssh-bridges/`.
- **Local / Dev bridge staging**:
  When testing a dev or local Windows build whose `Server.Version()` is e.g. `local` or `0.0.1`, compile the matching Linux bridge and place it in `<data>/ssh-bridges/` (e.g. `%APPDATA%\daisy-bloom\ssh-bridges\` or `%APPDATA%\daisy-bloom.debug\ssh-bridges\`) as documented in `bridge/docs/remote-ssh.md`.

---

## Step 5 — Verification Plan

1. **Repo guardrails & static checks**:
   - `bash scripts/guardrails.sh` (CommonJS plugin rules, `plugin-props.mjs`, `tables-check.sh`, `dialog-size.sh`, `cursor-allow.txt`, `file-size.sh`, `arch-check.sh`)
   - `bun run --cwd bridge typecheck` and `bun test --cwd bridge`
   - `cargo check -p opencode-desktop` and `bash scripts/clippy.sh`
2. **Windows build & packaging**:
   - Verify `.gitlab/release/windows-x64.sh` (or `apps/installer/scripts/package.ps1`) stages `ssh-bridges/daisy-bloom-bridge-linux-x64-baseline.gz` and `daisy-bloom-bridge-linux-arm64.gz`.
   - Verify `Retry start`, `Remove`, and app exit on Windows cleanly terminate the Linux `daisy-bloom-bridge` process inside WSL without leaving stale listeners (`crates/opencode-plugin-runtime/src/process/mod.rs`).
3. **End-to-end live verification on Windows + WSL `Ubuntu`**:
   - Ensure `gzip` and `pi` (`pi --version`, auth in `~/.pi/agent/`) exist in `Ubuntu`.
   - Open Daisy Bloom on Windows -> **Settings › Servers › Add server › Add WSL server**.
   - Confirm `Ubuntu` is listed, click **Install** (uploading `daisy-bloom-bridge-linux-x64-baseline.gz` to `~/.daisy-bloom/wsl/<version>/daisy-bloom-bridge`), then **Add WSL server**.
   - Verify the `Ubuntu` (`WSL`) server turns **Ready**.
   - Open a project under `~/<project>` in Ubuntu, send a Pi prompt (confirming session file creation under Ubuntu `~/.pi/agent/sessions/`), and open an embedded terminal tab (confirming a Linux shell inside Ubuntu and **Settings › Server › Terminal shell** listing Ubuntu's shells).
