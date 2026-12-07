# win-identity: the Windows install is Daisy Bloom, with its own icon

Repo root, Rust + PowerShell. Read `tasks/_wave6-common.md` first.

## Problem (orchestrator's audit, verify it)

- `crates/win-install/src/product.rs`: `EXE = "opencode-desktop.exe"`, `PUBLISHER = "OpenCode"`, `HOMEPAGE = "https://opencode.ai"`.
- `apps/installer/scripts/package.ps1` stages `opencode-desktop.exe` + `opencode-desktop.dll`, names artifacts `OpenCode-Rune-*`, the setup `opencode-rune-setup.exe`, and fetches OpenCode's `opencode-cli` into the install (`scripts/fetch-cli.mjs`, unless `OPENCODE_RUNE_BUNDLE_CLI=0`). Daisy Bloom never runs OpenCode's CLI; its server is the Pi bridge.
- `apps/desktop-thin/src/main.rs` loads `opencode-desktop.dll` by a fixed name; `apps/desktop-library/build.rs` embeds the icon as `opencode-desktop.dll`.
- `apps/desktop/assets/icon.ico` is already the pi mark (checked: 16-256 px). The old logo in the taskbar is therefore not the file: find the real cause. Candidates: Windows' icon cache keyed by the unchanged exe path/name; the toast/AppUserModelID registration (`IconUri`, `notification-icon.png`) and the Start menu shortcut written by `crates/win-install` (`register`); no `SHChangeNotify(SHCNE_ASSOCCHANGED)` after install/update; the dev launcher (`daisy-bloom.ps1`, Start menu "Daisy Bloom" in `HANDOFF.md`) pointing at `opencode-desktop.exe` without the app's AppUserModelID.

## Build

1. Installed files are Daisy Bloom's: `daisy-bloom.exe` (+ `daisy-bloom.dll` for the thin build), setup `daisy-bloom-setup.exe`, artifacts `Daisy-Bloom-<version>-windows-<arch>*`. One seam: `win_install::EXE` (and a DLL name beside it) used everywhere (thin loader, library build, updater, uninstaller, `package.ps1`). Keep cargo package/binary names (`opencode-desktop`) unchanged: renaming happens at staging, to keep the upstream merge small. Updating from an old install (old exe name) must still work, or say exactly why it cannot.
2. Do not bundle OpenCode's CLI: drop the `fetch-cli.mjs` step from `package.ps1`. Unit `bridge-bin` (in parallel) provides `bridge/scripts/compile.ts` producing `daisy-bloom-bridge.exe`; add a staging step that runs `bun run --cwd bridge compile -- --target bun-windows-<arch> --outfile <stage>\daisy-bloom-bridge.exe` guarded by `Test-Path bridge/scripts/compile.ts` so your branch works before theirs merges.
3. Publisher `Daisy Bloom` (or `pau-aran`), homepage `https://github.com/pau-aran/pi-rune`.
4. Fix the stale icon at its cause (step 1 likely fixes the cache; add `SHChangeNotify` after register if missing; make the shortcut and AUMID registration use the pi icon). Update `HANDOFF.md`'s Windows launcher notes if the dev launcher needs a change, and give the user the exact steps to refresh an existing install's icon.

## You own
`crates/win-install/**`, `apps/installer/**`, `apps/desktop-thin/**`, `apps/desktop-library/**`, the Windows icon/identity lines of `apps/desktop/build.rs` and `apps/desktop/src/workspace/lifecycle/launch/boot.rs`, the updater's exe-name use, `HANDOFF.md` Windows notes. Not `apps/desktop/src/workspace/servers/sidecar/**` (unit `bridge-bin`).

## Done when
`cargo check -p win-install -p opencode-rune-setup -p opencode-desktop --no-default-features --features knobs` passes on Linux; `rg -n 'opencode-desktop\.(exe|dll)|opencode-cli|OpenCode-Rune-' apps/installer crates/win-install apps/desktop-thin apps/desktop-library` shows only deliberate, commented leftovers (migration); `scripts/guardrails.sh` passes. Report what only a Windows run can confirm, as a short checklist for the user. Commit each step separately and push.
