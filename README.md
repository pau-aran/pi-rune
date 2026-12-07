<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-wordmark-dark.svg">
    <img alt="Daisy Bloom" src="docs/assets/readme-wordmark-light.svg" width="820">
  </picture>
</h1>

**Daisy Bloom** *(formerly Pi Rune)* is a fast, native desktop app for the [Pi](https://github.com/earendil-works/pi) coding agent, built in Rust on [Rune](https://github.com/anomalyco/rune).

Daisy Bloom gives Pi a GPU-accelerated desktop workspace — multi-session tabs, nested subsessions, side-by-side git diffs, an integrated terminal, and in-app provider and package management — while running your unmodified `pi` CLI underneath.

**Website:** [pau-aran.github.io/pi-rune](https://pau-aran.github.io/pi-rune/) · **Download:** [GitHub Releases](https://github.com/pau-aran/pi-rune/releases)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-hero-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme-hero-light.png">
    <img alt="Daisy Bloom workspace showing side tabs with nested subsessions, a session transcript, and a split git diff review panel" src="docs/assets/readme-hero-dark.png">
  </picture>
</p>

## Demo

[![Investigate an EU revenue drop across Snowflake MCP and an Apache Airflow connection, review the git diff, approve the production DAG backfill, and verify recovery in Snowflake](docs/assets/demo.gif)](docs/assets/demo.mp4)

Cross-source workflow combining the **Snowflake** MCP catalog server and an **Apache Airflow** data platform connection (`confirm-writes` policy in `prod`) with side-by-side git diff review. Mock Snowflake and Airflow data. Full quality with sound: [docs/assets/demo.mp4](docs/assets/demo.mp4).

## Why Daisy Bloom

- **Native speed, zero Electron.** Built in Rust on Rune with GPU-accelerated rendering, crisp text, and low memory overhead.
- **Your existing Pi setup, untouched.** Models, credentials, scoped models, extensions, skills, slash commands, and session history carry over automatically. Daisy Bloom never overwrites your Pi config files.
- **Zero lock-in.** Sessions are Pi's own JSONL files. Start a session in Daisy Bloom and resume it in your terminal anytime with `pi --session <id>` — or open terminal sessions right in the app.
- **Built for parallel work.** Keep multiple projects, git worktrees, and child subsessions open side by side with live status indicators.

## Features

- **Multi-session workspace & subsessions:** Organize sessions in side tabs (or top tabs) across projects and git worktrees, with live working, blocked, and done indicators. Delegate work to nested child sessions using the built-in `daisy-bloom session` CLI and skill.
- **Review, files, terminal, and browser beside your chat:** Inspect changes in unified or split git diffs, browse project files with quick open, run commands in integrated terminal tabs, or open the embedded browser pane without leaving the window.
- **Full Pi extension support:** Pi's interactive extension dialogs (`select`, `confirm`, `input`, `editor`) render as native forms, `notify` calls appear as toasts, and `setWidget` outputs display at the foot of the window.
- **Providers, models, and Pi packages:** Manage API keys in **Settings → Providers**, choose which models appear in the picker under **Settings → Models**, and browse, install, or remove packages in **Settings → Pi packages**.
- **MCP catalog:** Connect Snowflake, BigQuery, or Databricks in **Settings → Extensions → MCPs**. Results appear as tool output in the session. Use the switch to pause a server, or **Disconnect** to forget its saved credential.
- **Customizable native UI:** Follows your system appearance or switches between light and dark themes, with custom UI, code, and terminal fonts, zoom, and keyboard shortcuts.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-new-session-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme-new-session-light.png">
    <img alt="Daisy Bloom new session view with project and model pickers" src="docs/assets/readme-new-session-dark.png">
  </picture>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-settings-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme-settings-light.png">
    <img alt="Daisy Bloom Appearance settings showing theme, font, and Pi packages navigation" src="docs/assets/readme-settings-dark.png">
  </picture>
</p>

## How it works

```text
Daisy Bloom desktop  ──HTTP + SSE──▶  daisy-bloom-bridge  ──JSON lines──▶  pi --mode rpc
(native Rust / Rune)                  (bundled sidecar)                    (your pi, or the latest
                                                                            release, unmodified)
```

- **Desktop app** starts and manages the bundled `daisy-bloom-bridge` sidecar automatically.
- **Bridge (`bridge/`)** exposes a local HTTP/SSE workspace service (file browsing, git diffs, worktrees, PTY terminals, and session indexing) and maintains a pool of unmodified `pi --mode rpc` processes (up to 4 concurrent processes by default, evicting idle ones after 5 minutes).
- **Pi (`pi`)** is the `pi` binary on your `PATH`, or where Pi's installer puts it (`~/.pi/agent/bin`). Without one, the bridge downloads Pi's latest standalone release into its state folder (`~/.local/state/daisy-bloom/pi`) and keeps it updated at startup. Override with `DAISY_BLOOM_PI_BIN`. Because the bridge reads and resumes Pi's own session files, `pi --session <id>` opens any session started in Daisy Bloom directly in the terminal.

### What Daisy Bloom reads from your Pi setup

When you open Daisy Bloom on a machine where you already use Pi:

- **Projects & sessions:** every existing directory in your Pi session history appears ordered by recent activity, and first launch opens your most recent project.
- **Providers & credentials:** built-in providers, `models.json` entries, environment variables, and stored credentials work out of the box.
- **Models & effort:** your default provider, default model, default thinking level, and scoped models (`enabledModels`) populate the composer and model picker.
- **Extensions, skills & commands:** loaded directly by `pi --mode rpc`.

Pi's TUI-specific settings (such as terminal keybindings and terminal layout options) are not imported; Daisy Bloom follows your OS color scheme by default.

## Install

### Requirements

- **[Pi](https://github.com/earendil-works/pi)** installed and on your `PATH`:
  ```sh
  npm install -g @earendil-works/pi-coding-agent
  ```
- At least one configured model provider (save an API key in **Settings → Providers**, or run `pi auth login <provider>` in a terminal for OAuth and multi-field providers; extension-only providers use `/login` inside `pi`).

### Download a release

Prebuilt installers are published on [GitHub Releases](https://github.com/pau-aran/pi-rune/releases) and bundle `daisy-bloom-bridge`, so you do not need Rust or Bun installed.

| Platform | Download | Notes |
| --- | --- | --- |
| **macOS** (Apple Silicon) | `.dmg` | Drag **Daisy Bloom.app** to `/Applications`. Builds are ad-hoc signed; if Gatekeeper blocks first open, run `xattr -cr "/Applications/Daisy Bloom.app"`. |
| **Linux** (x64) | `.AppImage`, `.deb`, `.rpm` | Set `chmod +x` before launching the AppImage. `.deb` and `.rpm` install the `daisy-bloom` command and desktop entry. |
| **Windows** (x64) | `-setup.exe` | Builds are unsigned; if SmartScreen prompts, select **More info → Run anyway**. |

Daisy Bloom releases do not auto-update — download the latest release from GitHub Releases to upgrade.

### Build from source

Building from source requires Rust (installed automatically from `rust-toolchain.toml` via `rustup`) and [Bun](https://bun.sh) (`>= 1.4.5` on Windows) in addition to Pi.

On **Linux**, you can build and install `daisy-bloom`, its compiled bridge, desktop entry, and icons under `~/.local` with:

```sh
(cd bridge && bun install)
scripts/install-local.sh
```

For full build instructions on **macOS, Windows, and Linux**, running development builds or the bridge standalone, packaging installers, and contributor checks, see **[`docs/building.md`](docs/building.md)**.

## Configuration & data

- **App data directory:** Daisy Bloom stores its own settings apart from Pi in `~/.local/share/daisy-bloom` (Linux), `~/Library/Application Support/daisy-bloom` (macOS), or `%APPDATA%\daisy-bloom` (Windows). Debug builds use `daisy-bloom.debug`.
- **Plugins:** develop a plugin in its own repository and install it from the data directory's `plugins/` folder; see [`docs/external-plugins.md`](docs/external-plugins.md).
- **Throwaway profile:** set `RUNE_DIRS_ROOT=<folder>` to keep all app data under a single directory.
- **Bridge options:**
  - `DAISY_BLOOM_PI_BIN` — path to the `pi` executable (defaults to your `pi`, else a downloaded latest release).
  - `DAISY_BLOOM_MAX_PROCESSES` — max concurrent `pi --mode rpc` processes (default `4`).
  - `DAISY_BLOOM_IDLE_MS` — idle process eviction delay in milliseconds (default `300000`).

## License

MIT — see [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). Attribution and credits are also available in the in-app **About** page.
