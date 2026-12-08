# Building and running Daisy Bloom from source

Prebuilt installers are published on [GitLab Releases](https://gitlabdes.hiberus.com/paran/daisy-bloom/-/releases). Use this guide if you want to build Daisy Bloom yourself, run a development build against the bridge, or package installers.

## Requirements

- **Rust:** the toolchain pinned in [`rust-toolchain.toml`](../rust-toolchain.toml) installs automatically through `rustup`.
- **[Bun](https://bun.sh):** required to install dependencies, run, or compile the bridge (`>= 1.4.5` on Windows for ConPTY support).
- **[Pi](https://github.com/earendil-works/pi):** `npm install -g @earendil-works/pi-coding-agent`, signed in to at least one model provider.
- **Platform build dependencies:**
  - **Linux (Debian/Ubuntu):**
    ```sh
    sudo apt-get install -y clang cmake pkg-config nasm \
      libfontconfig1-dev libxkbcommon-dev libwayland-dev \
      libx11-dev libxcb1-dev libdbus-1-dev libudev-dev libssl-dev
    ```
    Add `rpm squashfs-tools` if you also want to build `.rpm` and `.AppImage` packages.
  - **macOS:** Xcode Command Line Tools (`xcode-select --install`).
  - **Windows:** Visual Studio C++ Build Tools and the Windows SDK.

## Quick install on Linux

To build a fast local binary, compile the bridge beside it, and install `daisy-bloom` plus its desktop entry and icons under `~/.local`:

```sh
(cd bridge && bun install)
scripts/install-local.sh
```

The install embeds the built-in plugins so they stay compatible with the binary when the checkout changes. Pass `--prefix <dir>` to change the install prefix, or `--binary <path>` to install an existing binary built with `OPENCODE_RUNE_EMBED_PLUGINS=1`.

## Build the desktop app and bridge

```sh
cargo build --profile dev-fast -p opencode-desktop --no-default-features --features knobs,mcp
(cd bridge && bun install)
```

This produces `target/dev-fast/opencode-desktop` (`.exe` on Windows). For an optimized build, use `--profile release-quick` or `--profile release` — see [`docs/fast-builds.md`](fast-builds.md) for the full profile matrix and faster local loops.

To compile the bridge into a standalone executable (`bridge/dist/daisy-bloom-bridge`):

```sh
bun run --cwd bridge compile
```

When `daisy-bloom-bridge` (or `daisy-bloom-bridge.exe`) sits beside the app executable, Daisy Bloom launches it automatically with no environment variables.

## Browser

The embedded browser pane (`Ctrl+Alt+B`) installs its CEF sidecar (`apps/browser-engine`) from an index baked into the app at build time (`crates/browser-pane/src/source.rs`). On Linux the default trust is empty, and upstream's feed only serves its latest build, so build a local feed from this repo:

```sh
# Linux (needs curl, jq, tar, strip, zstd)
scripts/browser-engine-feed.sh
```

This writes the archive and `index.json` into `${XDG_DATA_HOME:-~/.local/share}/daisy-bloom/browser-engine-feed` and prints the two environment variables (`OPENCODE_BROWSER_ENGINE_SOURCE` and `OPENCODE_BROWSER_ENGINE_TRUST=local`) to export before running `cargo build` (including `--profile release-quick` or `--profile release`). `scripts/install-local.sh` picks up that feed automatically when present.

On Windows, run `pwsh scripts/browser-engine-feed.ps1` (writes to `%LOCALAPPDATA%\daisy-bloom\browser-engine-feed`) and build with the printed `$env:OPENCODE_BROWSER_ENGINE_SOURCE` and `$env:OPENCODE_BROWSER_ENGINE_TRUST`.

Re-run the feed script after an upstream `ENGINE_REVISION` or CEF bump; the app verifies the archive's size and SHA-256 and installs the newer version beside the previous one.

## Run a dev build

### Managed bridge (recommended)

Point the app's sidecar at the bridge so Daisy Bloom starts and stops it automatically. Double quotes group arguments containing spaces; backslashes stay literal.

**macOS / Linux:**

```sh
OPENCODE_DESKTOP_SIDECAR_COMMAND="bun run \"$PWD/bridge/src/index.ts\"" \
  target/dev-fast/opencode-desktop --live
```

**Windows (PowerShell):**

```powershell
$env:XDG_STATE_HOME = "$env:LOCALAPPDATA\daisy-bloom\state"
$env:OPENCODE_DESKTOP_SIDECAR_COMMAND = "`"$((Get-Command bun).Source)`" run `"$PWD\bridge\src\index.ts`""
target\dev-fast\opencode-desktop.exe --live
```

### Standalone bridge

Useful when iterating on `bridge/` without restarting the desktop app:

```sh
(cd bridge && bun run src/index.ts serve --port 4310)
target/dev-fast/opencode-desktop --live --server http://127.0.0.1:4310
```

### Throwaway profile

Set `RUNE_DIRS_ROOT=<folder>` to redirect every config, data, cache, and state directory Daisy Bloom writes under `<folder>`.

## Packaging

Release tags (`v*.*.*`) are built and published automatically by [`.github/workflows/pi-release.yml`](../.github/workflows/pi-release.yml). To package locally:

- **Linux** (`.AppImage`, `.deb`, `.rpm`):
  ```sh
  cargo build --locked -p opencode-desktop --profile release-quick
  OPENCODE_RUNE_VERSION=0.1.0 OPENCODE_RUNE_BUILD_CHANNEL=local \
    bash apps/desktop/scripts/package-linux.sh target/release-quick/opencode-desktop out/
  ```
- **macOS** (`Daisy Bloom.app`, ad-hoc signed):
  ```sh
  OPENCODE_RUNE_VERSION=0.1.0 OPENCODE_RUNE_BUILD_CHANNEL=local \
    apps/desktop/scripts/build-app.sh out/
  ```
- **Windows** (`-setup.exe`, PowerShell):
  ```powershell
  $env:OPENCODE_RUNE_VERSION = "0.1.0"
  $env:OPENCODE_RUNE_BUILD_CHANNEL = "local"
  pwsh apps/installer/scripts/package.ps1 -Out out -Arch x64
  ```

## Environment variables

| Variable | Purpose |
| --- | --- |
| `DAISY_BLOOM_PI_BIN` | Override the `pi` executable path (defaults to your `pi`, else a downloaded latest release). |
| `DAISY_BLOOM_MAX_PROCESSES` | Maximum pooled `pi --mode rpc` processes (default `4`). |
| `DAISY_BLOOM_IDLE_MS` | Idle process eviction timeout in milliseconds (default `300000`). |
| `RUNE_DIRS_ROOT` | Redirect all app directories under a single folder. |
| `OPENCODE_DESKTOP_SIDECAR_COMMAND` | Override the bridge command launched by the app. |

## Checks

```sh
scripts/guardrails.sh                        # desktop app: architecture, file size, and table checks
(cd bridge && bun run typecheck && bun test) # bridge: typecheck and test suite
```

See [`ARCHITECTURE.md`](../ARCHITECTURE.md) for the workspace crate layout and [`AGENTS.md`](../AGENTS.md) for repository conventions.
