# pi-packages: providers the Pi way, and Pi packages from the app

Bridge + Rust settings page. Read `tasks/_wave7-common.md` first.

## Problem
- Settings › Providers shows "Popular providers" from upstream's hard-coded list (`features/settings/src/pages/providers.rs` `POPULAR`: OpenCode Zen, OpenCode Go, ...). Daisy Bloom must not show OpenCode Zen/Go anywhere. Remove the Popular section.
- In Pi many providers come from extensions (packages), e.g. the user's `pi list`: `git:github.com/dmmulroy/pi-claude-cli` (provider `pi-claude-cli`), `npm:pi-antigravity-acp-provider` (Gemini). Built-in providers may need only a key; others need a package first. The app does not explain or support that.
- Pi packages: `pi install|remove|list|update` (`node_modules/@earendil-works/pi-coding-agent/docs/packages.md`), gallery `https://pi.dev/packages` (npm keyword `pi-package`).

## Build
1. **Audit first** (write `bridge/docs/providers.md`): which providers Pi has built in, which only via packages, how extension providers register (`pi.registerProvider`?), what auth they need, and how today's `providers` unit work (`src/catalog/provider/*`, `src/routes/integration.ts`) treats extension providers. Recommend the native flow.
2. **Remove Popular** from Settings › Providers; in its place a short "Get more providers" row linking to Pi packages (below).
3. **Pi packages from the app**: a "Pi packages" page (or section under Settings › Extensions, decide by reading `features/settings/src/pages/extensions.rs`) listing installed packages (`pi list`) with Remove, and Install from a source string (`npm:...`, `git:...`) plus a link to `https://pi.dev/packages`. If a searchable list is cheap (npm search API `registry.npmjs.org/-/v1/search?text=keywords:pi-package`), add it. Run installs through unmodified `pi install/remove` in the bridge (new route file), stream or poll progress, then refresh the catalog so new providers/models appear.
4. Prefer a `plugins/pi-packages/` Luau settings page if the plugin API can draw it (no Rust); otherwise a fork-owned Rust page file with minimal registration lines.

## You own
`features/settings/src/pages/providers.rs` (Popular removal only), new page/plugin files, `bridge/src/routes/packages.ts` (new), `bridge/src/catalog/provider/**` and `bridge/src/routes/integration.ts` (shared with nobody else this wave), `bridge/docs/providers.md`.

## Ports
Bridge `4343`. Installs only against `PI_CODING_AGENT_DIR=/tmp/daisy-bloom-pi-packages/pi-agent` (never the user's `~/.pi/agent`).

## Done when
Snapshots you looked at: Providers page without Popular/Zen; the packages page listing packages; installing a small real package (e.g. one with a provider) into the isolated agent dir, after which its provider shows in Settings › Providers and its models in the picker; removing it. Tests for the bridge route. Commit each step and push.
