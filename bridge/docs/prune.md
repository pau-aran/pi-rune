# Prune: what Daisy Bloom could stop carrying

Survey of 2026-12-01 (wave 5, branch `prune`, from `pi` at `65eaad59`). Nothing is deleted on `pi`. The prototype in section 3 is on branch `prune` only. Merging it needs the user's decision.

## 1. The main finding

**Code we never edit costs no merge conflicts.** `git merge upstream/dev` applies upstream's changes to untouched files cleanly, however dead they are for Daisy Bloom. Removing code changes the files, and so creates merge cost:

- **Deleting** a file turns every later upstream edit to it into a modify/delete conflict.
- **Gating** with `cfg` puts lines that can conflict into the upstream files that hold the gate.

Pruning has three possible payoffs. None of them is "less maintenance" by default:

1. **Visible dead ends go away.** Examples: the Automations button (an empty "No automations yet" page on the bridge), Settings › Pairing, `/mcp`, `/btw`, Add SSH server. This is the real gain.
2. **Build time.** Small. In a clean build, all of this repository's own crates take 523 s of 6,500 s compile-unit time (8%). Rune, wgpu, image codecs and the other third-party crates take the rest. The longest local unit is `opencode-desktop` itself (104 s, on the critical path).
3. **Binary size.** Small. The three prototype items together are 0.9% of the binary.

Pruning also has a new cost. A feature-off build is a configuration upstream CI never compiles. When upstream changes how the shell calls a stubbed module, our build breaks. The fix lives in files we own (`apps/desktop/src/pruned/`), not in a merge conflict, but someone has to make it.

## 2. Inventory

Verdicts:

- **used**: Daisy Bloom shows it and it works on the bridge.
- **dead**: unreachable, or reachable but empty or failing, because of the bridge's answer or our own rebrand.
- **unclear**: works without the server, or works in part. This needs the user's call.

Column meanings:

- **Lines**: tracked `.rs`/`.luau`/`.wgsl` lines.
- **Churn**: `git log --since=60.days --oneline upstream/dev -- <path> | wc -l`, counted on 2026-12-01.
- **Unit s**: compile-unit seconds in the clean baseline build (`cargo --timings`), where the item is a separate crate.

Bridge answers are from `src/routes/declined.ts`, `src/routes/session.ts` and `src/server.ts`. Any contract path the bridge does not serve gets an untagged `501`.

### Feature crates (`features/*`)

| Item | Verdict | Evidence | Mechanism if removed | Lines | Churn | Unit s | Risk |
|---|---|---|---|---:|---:|---:|---|
| `mcp` (+ `apps/desktop/src/dialogs/mcp.rs` 185) | **used** (was dead) | The bridge serves `/api/mcp` and the switch for its built-in catalog (Snowflake, BigQuery, Databricks; `docs/mcp-catalog.md`), so the MCPs dialog and Settings › Extensions › MCPs have real servers. Build with the feature on. | **Prototyped**: Cargo feature `mcp` + stub (keep it on) | 1,735 | 7 (+9) | 4.2 | low. The stub keeps 2 empty overlays that other overlays order against. |
| `egg` (+ `surfaces/egg.rs` 59) | **dead** (by our rebrand) | It comes out of the OpenCode wordmark, which `daisy_mark.rs` replaced in `draft.rs`. The palette's "Play Brick Breaker" needs `egg.found`, which only the wordmark sets. | **Prototyped**: Cargo feature `egg` + stub | 6,850 | 12 (+9) | 7.5 | low. `appearance.poll` orders after `egg.poll`, so the stub keeps an empty `egg.poll`. |
| `updater` (+ `surfaces/updater.rs` 377, `update-delta`, `tar-zst`, `authenticode` on macOS/Windows) | **dead** (by rebrand `2c4a46cb`) | `make_platform` returns `None` outside a debug test feed. No separate Updates page in the Settings list (checked with `--snap`). | **Leave.** The build identity (`build_version`, `build_channel`, `revision`) lives here and is used from 22 files. | 5,191 | 40 | 3.2 | a stub would be large, against high churn |
| `subagents` | dead in part | `/api/experimental/job` → 501 (background shells gone). Pi has no subagents (only extensions could add them). | leave | 2,355 | 15 | 4.5 | 16 desktop files use it |
| `history` | used in part | Navigation and Jump to message work. Rewind and Fork call session endpoints the bridge does not serve (501). | leave. Better: serve fork/rewind from Pi's own tree (bridge work). | 2,829 | 15 | 4.3 | – |
| `inbox` | used in part | The bridge lists a running session's undelivered prompt and steers in `GET …/inbox` and rejects queued prompts (501). The steer path is used, including steers into a working session. | leave | 4,668 | 18 | 8.3 | – |
| `connect` | used in part | Model picker catalog reads are used. Provider and integration connect needs auth endpoints the bridge does not serve. `/api/integration` → `[]`. | leave (12 desktop files) | 6,528 | 21 | 7.6 | – |
| `workspace-tools` | used in part | The worktree picker and search are used. The `rune` client MCP hub gets `client-mcp` → 501. | leave | 3,098 | 14 | 5.6 | – |
| `timeline-extras` | used in part | Question and form state is used by Pi extension UI. Permissions get `[]`. | leave | 1,892 | 7 | 3.8 | – |
| `dictation` (+ `hex-client`) | unclear | Needs no server. Drives the Hex dictation app, which runs on macOS only, so it does nothing on Linux/Windows. | `cfg(target_os = "macos")` or a Cargo feature | 1,013 (+1,490) | 8 (+22) | 4.4 | – |
| `tab-groups`, `tips`, `notifications`, `open-in`, `narrow` | used | Local UI | keep | – | – | – | – |
| `annotations`, `composer-input`, `files`, `find`, `mentions`, `panels`, `projects`, `restore`, `review`, `session-menu`, `settings`, `switcher`, `terminal-surface` | used | Sessions, files, git, terminals: checked live in earlier waves (`HANDOFF.md`) | keep | – | – | – | – |
| `office` (+ `office-protocol`, `office-preview`, `apps/office-engine`) | **dead, already off** | Upstream's own Cargo feature `office`. Our `--no-default-features` build never compiles it. | nothing to do | 4,682 | 14 | 0 | – |

### Desktop modules (`apps/desktop/src/`)

| Item | Verdict | Evidence | Mechanism | Lines | Churn | Risk |
|---|---|---|---|---:|---:|---|
| `surfaces/automations` | **dead** | `/api/experimental/automation` → 501. The titlebar, sidebar and Home buttons still show. On the bridge the page reads "No automations yet" with no way to add one (snapshot, section 3). | **Prototyped**: Cargo feature `automations` + stub, buttons hidden | 2,791 | 8 | low |
| `surfaces/browser` (+ `browser-pane`, `browser-extensions`, `browser-policy`, `plugins/browser`) | unclear | On Linux `crates/browser-pane/src/source.rs` defaults to empty trust (`Fault::NotPublished`), and Anomaly's feed only serves its latest engine; source builds need a local engine feed (`scripts/browser-engine-feed.sh` / `scripts/browser-engine-feed.ps1`, `OPENCODE_BROWSER_ENGINE_TRUST=local`). The agent cannot drive it: RPCs get `rpc.not_found`. | Cargo feature + stub, if the user wants it gone | 20,020 + 23,853 + 4,557 + 4,446 + 10,014 Luau | 129 + 188 + 7 + 24 + 100 | **high.** The biggest saving (≈50 s of unit time, ≈58k Rust lines), but also the highest churn, and 26 desktop files call it. |
| `stories` | dead for users | Upstream's own Cargo feature `stories`, already off in our build | nothing to do | 6,339 | 139 | – |
| `session/composer/free_limit`, `workspace/lifecycle/page_sign_in` | dead | OpenCode Zen free-tier limit and the web build's sign-in | leave (small) | 308, 37 | 4, 1 | – |
| `workspace/lifecycle/rune_mcp`, `jobs` | dead in part | `client-mcp` 501 and `job` 501 settle quietly (`contract/boot-requests.md`) | leave | 149, 132 | 7, – | – |

### Plugins (`plugins/*`, Luau; built into the binary, read from disk in debug builds)

| Plugin | Verdict | Evidence | Lines | Churn |
|---|---|---|---:|---:|
| `goal` | **dead** | The bridge answers `opencode.goal/get` with `null` to hide the pill. `/goal` commands use `POST …/command` → 501. | 425 | 8 |
| `usage` | **dead** | `usage/limits` → `data: null` (signed out). The OpenCode Go and Console budgets don't exist for Pi. | 1,514 | 4 |
| `pairing` | **dead** | Settings › Pairing is visible (snapshot) and pairs through OpenCode's background service | 1,250 | 13 |
| `ssh` | **live** (back on) | "Add SSH server" starts the Daisy Bloom bridge on the host (`remote-ssh.md`) | 1,941 | 15 |
| `wsl` | **dead** (Windows only, `os = ["windows"]`) | Starts OpenCode servers in WSL distros | 2,594 | 10 |
| `btw` | **dead** | `/btw` posts `…/generate` → 501 | 937 | 11 |
| `sources` | **dead** | Draws OpenCode web-search tool parts, which Pi doesn't emit | 688 | 7 |
| `microsoft-office` | **dead, and errors** | Our build has no Office service: every start logs `plugin microsoft-office: runtime error: there is no service "Office"` (both binaries, in every run) | 335 | 8 |
| `updater` | **dead** | The updater never starts (rebrand). It still registers a "Check for Updates…" app-menu item (enabled by updater state), a hidden command, and an Updates section on Settings › Preferences. | 814 | 21 |
| `details` | used in part | Its skills list is served (`/api/skill`). Its MCP section lists the catalog servers (`/api/mcp`) and the plugin list is empty. | 2,256 | 13 |
| `browser` | unclear | See `surfaces/browser` above | 10,014 | 100 |
| `context`, `file`, `review`, `terminal`, `rune-ui`, `debug`, `types`, `pi-toast`, `pi-widget` | used | Context ring and cost show on a bridge session (snapshot) | – | – |

### Apps and other crates

| Item | Verdict | Evidence | Mechanism | Lines | Churn |
|---|---|---|---|---:|---:|
| `apps/web` (+ `ureq-web`) | dead for us | We ship no web build. `-p opencode-desktop` never compiles it. | **leave**: costs nothing | 270 (+541) | 61 (+11) |
| `apps/browser-engine` | follows the browser verdict | Outside the workspace; built on demand by `scripts/browser-engine-feed.{sh,ps1}` for source installs | leave | 33,780 | 140 |
| `apps/installer`, `apps/desktop-thin`, `apps/desktop-library`, `win-install` | unclear | The Windows package. The rebrand already edits `package.ps1` and `product.rs`. Needed if Daisy Bloom ships a Windows installer. | leave | 637, 162, 52, 997 | 19, 2, 3, 14 |
| `rune-drive`, `otlp-lite`, `harness-log`, `net-trust` | used by tooling | Small; `--script`/drive and telemetry plumbing | leave | 1,037, 223, 173, 120 | 1, 8, 1, 1 |

## 3. Prototype: default-on Cargo features with stubs we own

The mechanism copies upstream's own `office` and `stories` features: upstream added both as default-on Cargo features in the last 60 days.

- **Default on.** Upstream's build and CI are unchanged.
- **Daisy Bloom build.** The original pruned build used `--no-default-features --features knobs`. Daisy Bloom now uses `--no-default-features --features knobs,mcp`: MCPs are back on, while Automations and the Easter egg remain off.
- **Stubs in our files.** When a feature is off, `#[path]` swaps the module for a stub in `apps/desktop/src/pruned/`, a folder we own. Each stub keeps only what the shell calls, inert.

Commits `d39b2fa3` and `b7d39188` on `prune` do this for three items:

| Item | Cargo feature | Stub | Not built when off |
|---|---|---|---|
| Automations screen | `automations = []` | `pruned/automations.rs` | `surfaces/automations` (2,791 lines). Its titlebar, sidebar and Home buttons are hidden with `cfg!(feature = "automations")`. |
| Easter egg | `egg = ["dep:opencode-feature-egg"]` | `pruned/egg.rs` | `features/egg` + `surfaces/egg.rs` (6,909 lines) |
| MCPs dialog | `mcp = ["dep:opencode-feature-mcp"]` | `pruned/mcp.rs` | `features/mcp` + `dialogs/mcp.rs` (1,920 lines) |

That is 11,620 lines no longer built, replaced by 192 stub lines.

**Upstream lines changed:** +26/−9 in 6 files, listed below with each file's upstream commits in the last 60 days:

| File | Lines changed | Upstream commits, 60 days |
|---|---|---:|
| `apps/desktop/Cargo.toml` | the `default` line, 2 `optional` dependencies, and 3 new feature lines with a comment | 120 (the lines we touch changed 7 times) |
| `surfaces/mod.rs` | +8 | 2 |
| `dialogs/mod.rs` | +4 | 2 |
| `shell/view/titlebar.rs` | 1 | 15 |
| `shell/view/sidebar.rs` | 3 | 23 |
| `shell/view/home/projects.rs` | 2 | 22 |

The gates in the two `mod.rs` files can also be offered upstream as plain optional features.

### Measurements

**Environment.** Measured on Linux (WSL2), 22 cores, with other wave-5 units building on the same `CARGO_TARGET_DIR` at the same time (load 15–34).

**Binary size.** Same tree, built as `dev-fast` with `--features knobs` against `--features knobs,automations,egg,mcp`. Both binaries are the hashed `deps/opencode_desktop-*` artifacts. The shared `target/dev-fast/opencode-desktop` is overwritten by other units' links, so copies of it are unreliable.

| | before (features on) | after (features off) | change |
|---|---:|---:|---:|
| file | 256,149,144 B | 253,691,728 B | −2.46 MB (−0.96%) |
| stripped | 170,185,592 B | 168,685,592 B | −1.50 MB (−0.88%) |
| `.text` | 163,854,518 B | 162,429,190 B | −1.43 MB |

**Clean build.**

- **Baseline.** A full clean build (513 crates) took 722 s wall.
- **Estimate.** The removed units account for ≈14 s of 6,500 s compile-unit time: `opencode-feature-egg` 7.5 s, `opencode-feature-mcp` 4.2 s, and ≈2 s from `opencode-desktop` (≈3,000 of 135,000 lines). In wall time that is below what this machine can resolve. Two A/B rebuilds measured 35 s against 70 s and 449 s, because other units' builds triggered dependency rebuilds and lock waits. So no measured wall-time difference is claimed.
- **Careful.** Changing `CARGO_INCREMENTAL` changes the fingerprints of every crate in the shared target, so every other unit rebuilds everything. Measure with the default environment.

**The app still works.** Checked with the after binary, the bridge on `4322` and `RUNE_DIRS_ROOT=/tmp/daisy-bloom-prune`:

- **New-session page.** It renders with the pi mark and composer. In `--tree`, `titlebar-nav` holds `home` and `search` but no `automations`. The before binary also has `titlebar-nav/automations`, and tapping it shows the empty "No automations yet" page.
- **Home.** Settings and Help remain, without Automations. A profile that last showed Automations opens on Home.
- **Session.** In a fresh profile: open the project `/tmp/daisy-bloom-prune/scratch`, then prompt "Read calc.py and list its functions." Pi reads the file and answers (`add`, `sub`); the context ring shows 10k tokens · $0.01.
- **Guardrails.** `scripts/guardrails.sh` passes 11/11.
- **Warnings.** The build has the same warnings as the baseline: the stubs mark the order slots and `start_mcp_settled` as used.

## 4. Other mechanisms, compared

| Mechanism | Saves build | Hides dead UI | Upstream lines touched | Merge cost |
|---|---|---|---|---|
| Delete files or folders | yes | yes | all call sites | **worst**: a modify/delete conflict on every upstream edit (e.g. `features/egg` 12 commits in 60 days) |
| Drop from `members`/`default-members` | only for crates nothing depends on (`apps/web`, `apps/installer`), which our build already skips | no | root `Cargo.toml` (high churn) | low gain |
| Don't register a `Feature` (`kernel.rs`) | no | partly: commands and polls go, buttons that call the module stay | 1 line each | low, but the overlay and system ordering against the missing ids panics at start (`egg.poll`, `dialog.mcp`) |
| **Default-on Cargo feature + stub in `pruned/`** | yes | yes | a few `cfg` lines per item | **lowest for Rust.** Stubs can break at compile time when upstream adds a call; the fix stays in our file. |
| Plugin drop list: filter `sources::builtins()` by a list in a file we own | no Rust; embedded bytecode only | yes | ≈2 lines in `apps/desktop/src/plugin_host/runtime/sources.rs` | **lowest overall.** One seam covers every plugin; disk and embedded built-ins both go through `builtins()`. |
| Bridge answers | no | only where Daisy Bloom already hides a feature on 501 or empty | 0 | none; already done for everything it can hide (`contract/boot-requests.md`) |

## 5. Recommended plan, in order

1. **Plugin drop list** (not prototyped; ≈2 upstream lines plus a list file). Drop `goal`, `usage`, `pairing`, `ssh`, `wsl`, `btw`, `sources`, `microsoft-office` and `updater`. This removes visible dead ends (Settings › Pairing, Add SSH server, `/btw`, the Usage dialog) and the `microsoft-office` error logged at every start. No build-time change.
2. **Merge the prototype** (`automations`, `egg`, `mcp`). It removes the Automations buttons and `/mcp`, for 26 changed upstream lines and 192 lines of stubs we own. Optionally offer the three features upstream, as with `office` and `stories`, so the `cfg` lines stop being ours.
3. **Decide the browser.** Either keep it as a local browser, or drop it the same way. Dropping it is the only item that would move build time noticeably (≈50 s of unit time, ≈58k Rust lines + 10k Luau), but it has the most churn and call sites, so the stub would need regular fixes.
4. **Leave the rest.** That covers the partly used features (`history`, `inbox`, `subagents`, `connect`, `workspace-tools`, `timeline-extras`): hiding their dead parts means edits inside high-churn upstream files. Where Pi can support the feature, serve it from the bridge instead (fork and rewind from Pi's session tree). The updater is already inert, and it holds the build identity.
5. **Never delete** `apps/web`, `apps/browser-engine`, `apps/office-engine`, `crates/office-preview` or the Windows packaging. Our build doesn't compile them, so they cost nothing.

## Decision (2026-12-01)

The user keeps the browser pane: it may be useful later (for example if the bridge serves the `experimental.browser/*` RPCs so Pi can drive it). Recommendations 1 and 2 are approved.
