# fixes: Ctrl+L in the terminal, the Context panel error, contract sync, a `daisy-bloom` command on Linux

Repo root. Read `tasks/_wave7-common.md` first. Four independent work units: one commit (or more) each, pushed after each.

## 1. Ctrl+L reaches the terminal
`crates/opencode-ui/src/keymap/mod.rs:206` binds `input.focus` to `ctrl+l` globally and `apps/desktop/src/shell/input/shortcuts.rs` dispatches it `BeforePlugins`, so a focused terminal never gets Ctrl+L (clear screen). Official registers it only on the new-session screen (`~/dev/refs/anomalyco_opencode/packages/app/src/new-session/commands.tsx:36-41`). Make a focused terminal (and any other focused text-taking surface official would leave alone) receive Ctrl+L; keep Ctrl+L focusing the prompt elsewhere as official does. Check other global chords that steal shell keys from the terminal (Ctrl+W, Ctrl+T, Ctrl+N, Ctrl+B ...) against official and report them; fix only clear cases. Verify with a scripted run that types into a terminal pane (or a live run), PNG.

## 2. "runtime error: unknown prop `borderSides`" in the Context panel
Shown under Raw messages (screenshot `/tmp/pi-clipboard-0f9f53ac-ca40-4ef4-9c9d-dcfde0e3a0bd.png`). `plugins/context/tab.luau:127` puts `borderSides` on a `ui.box`; the spec allows it on `ui.frame` only (`crates/opencode-plugin-spec`). Upstream `dev` (`301cf1be`) still has the bug. Fix it the way upstream would (spec or plugin; read `crates/opencode-plugin-spec/docs/writing-a-plugin.md`), check `plugins/browser/extensions.luau:873` and other `borderSides` uses, keep the look (PNG before/after). Write a short upstream issue/PR text in your report.

## 3. Contract sync to upstream's OpenCode target
Upstream moved its official target (ledger round 407, official `c31dca429a`; see `docs/upstream-sync/`). Follow `bridge/docs/parity.md` upstream-sync section: update `bridge/contract/opencode-openapi.json` from the official rev (`~/dev/refs/anomalyco_opencode`: fetch, do not change the checkout's branch for others; use a separate worktree under `/tmp`), `bun run gen:api`, fix type errors, report endpoint/event changes Daisy Bloom now sends that the bridge must answer.

## 4. `daisy-bloom` on Linux
The user runs `~/dev/daisy-bloom-bin/opencode-desktop`; Linux packages install `/usr/bin/opencode-rune` (`apps/desktop/scripts/package-linux.sh`). Make Linux packaging install the command as `daisy-bloom` (keep cargo's `opencode-desktop`), and add `scripts/install-local.sh`: build dev-fast (or take a given binary), compile the bridge (`bun run --cwd bridge compile`), install to `~/.local/lib/daisy-bloom/` with `~/.local/bin/daisy-bloom`, a `dev.pauaran.daisy-bloom.desktop` entry and hicolor icons (`apps/desktop/assets/icon/linux/`), so Walker/the dock show Daisy Bloom with the pi icon. Run it into a temp `HOME`/`--prefix` to prove it; do not install into the user's real home.

## You own
Items' files above; `scripts/install-local.sh`; `bridge/contract/**`, `bridge/src/opencode-api.d.ts` and type fixes they force.

## Ports
Bridge `4345`.
