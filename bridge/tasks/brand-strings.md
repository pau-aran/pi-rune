# brand-strings: no "OpenCode" in front of the user

Repo root, Rust. Read `tasks/_wave5-common.md`.

## Goal
The user still sees "OpenCode" in the UI, notably while the app opens and closes (launch/boot screens, the "starting local OpenCode background service" path, quit/closing dialogs, server-connect screens), and in menus, settings, tooltips, empty states, about, notifications. Make every user-visible product name read **Daisy Bloom** (or **Pi** where it names the agent/server the user talks to; decide per string and list your rule).

## Approach
1. **Inventory first.** Find every user-visible "OpenCode"/"opencode" string: `crates/opencode-i18n/locales/{official,rune}/en.json` (~125 English strings, 63 locales), hard-coded Rust strings in `apps/`, `features/`, `crates/session-view`, `crates/opencode-ui`, Luau plugins, window titles, the macOS menu, notifications, `eprintln!` lines only if a user can see them. Also look at what actually shows at open and close (run the app windowless with `--snap` at boot, and look at the quit path).
2. **One seam, not 63 locale edits.** Find the smallest mechanism: e.g. a product-name substitution where the i18n catalog hands out strings (`crates/opencode-i18n/src`, build script), or an overlay of fork-owned strings, so locale files stay identical to upstream. Judge carefully which strings must keep "OpenCode" because they name the protocol, a provider (OpenCode Zen/Go), or a URL; those stay.
3. Hard-coded Rust strings: change at the definition with the fewest lines; report each.
4. Help/feedback links in `app_menu.rs` point at `https://github.com/pau-aran/pi-rune` issues.

## Ports
Direct mode bridge on `4320`, `RUNE_DIRS_ROOT=/tmp/daisy-bloom-brand-strings`.

## Done when
- Snapshots you looked at show the boot screen, the new-session page, settings, the menu, and the quit/close state with no stray "OpenCode" (list any that remain and why).
- `scripts/guardrails.sh` passes (`tables-check` checks locale coverage).
- Report: the seam, every upstream file and line count changed, strings deliberately left.
