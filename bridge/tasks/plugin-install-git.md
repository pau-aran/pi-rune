# plugin-install-git: install a Daisy Bloom plugin from a Git link

Repo root. Read `AGENTS.md` (repo root and `bridge/`), `ARCHITECTURE.md`, and the folder install this extends: `apps/desktop/src/plugin_host/runtime/install.rs`, `apps/desktop/src/plugin_host/ui/install_dialog.rs`, `apps/desktop/src/plugin_host/ui/view.rs` (Settings › Extensions › Plugins), `apps/desktop/src/plugin_host/feature.rs` (palette commands).

## Goal
Settings › Extensions › Plugins gets "Install from Git link…" beside "Install from folder…". The user pastes a link to a GitHub/GitLab (or any git) repository; the app clones it and installs the plugin it finds, through the same path as a folder install (replace confirmation, copy into `<data>/plugins/<id>`, trust prompt on adopt).

The test case is a real private repo: `https://gitlab.example.com/<user>/<repo>.git`, whose plugin lives in `plugin/` (`plugin.toml` there, not at the root). A local copy is at `~/dev/<repo>` (read only; never push to it).

## Design (decided with the user)
- Clone with the system `git` (`git clone --depth 1 [--branch <ref>] <url> <temp dir>`), never a Rust git library, so private repos use the user's own SSH keys / credential helper. No password handling in the app. `GIT_TERMINAL_PROMPT=0` so a missing login fails instead of hanging; show a plain message for auth failure, not found, and git missing from `PATH`.
- Accepted links: `https://host/owner/repo`, `...repo.git`, `git@host:owner/repo.git`, `ssh://...`, and tree links `https://github.com/o/r/tree/<ref>/<sub>` and `https://<gitlab>/o/r/-/tree/<ref>/<sub>` (ref and subfolder taken from the link). Reject anything else, and anything starting with `-`.
- Finding the plugin: the subfolder from the link if given; else `plugin.toml` at the clone root; else one level down. Several found: let the user pick one (or, if that's much bigger, fail listing them and say so in the report). None: a clear error.
- Same explicit state machine as the folder install: extend `State`/`Event`/`step` (e.g. `EnteringLink` → `Cloning` → existing `Checking`/`ConfirmReplace`/`Copying`). Clone on a worker, result as an event. Delete the temp clone in every outcome.
- Record the source link (and subfolder/ref) with the installed plugin so it can be updated later.

## Work units (commit and push each as it is done)
1. The link parser and the clone + find step (no UI yet), wired into the machine.
2. The dialog and button in Settings › Extensions, plus a command-palette entry "Install plugin from Git link…" next to the existing install command; i18n strings in `crates/opencode-i18n/locales/rune/en.json`.
3. **Update:** an installed plugin that came from a link shows "Update", which re-clones the recorded link and replaces it through the same path.
4. End to end: install the Jira plugin from `https://gitlab.example.com/<user>/<repo>.git` (and from its `/-/tree/main/plugin` link) in a dev build with an isolated profile; also a public GitHub repo if you can find a small plugin, or a local bare repo (`file://`). Uninstall it again. If the GitLab clone needs credentials you don't have in this shell, say so and test with a `file://` copy of the local checkout instead.

## Rules
- Worktree `~/dev/stack/daisy-bloom-wt/plugin-install-git`, branch `feat/plugin-install-git`. `git push -u origin feat/plugin-install-git` after every unit. Never push `main`. Do not change git config.
- Isolated runs only: `RUNE_DIRS_ROOT=/tmp/daisy-bloom-plugin-git`, `XDG_STATE_HOME=/tmp/daisy-bloom-plugin-git/state`, `XDG_DATA_HOME=/tmp/daisy-bloom-plugin-git/data`. Never touch the user's installed Daisy Bloom or `~/.local/share/daisy-bloom/plugins`.
- Root `AGENTS.md`: no tests in app code, explicit state machines, files `<= 800` lines, dialogs use a `DialogSize` preset, new `.cursor`/`.link` uses go in `scripts/cursor-allow.txt`. Smallest diff; match the existing install code's style.
- Windows: the clone runs Windows `git`; check by reading that paths, temp dirs and process spawning work there (no console window flashing: use the app's existing no-window spawn helper if there is one).

## Done when
`scripts/guardrails.sh` passes, `scripts/clippy.sh` reports nothing in your files, `cargo check -p opencode-desktop` builds. Final report: commits, what you verified and how (PNG paths you looked at), what you could not verify, and anything Windows-only still to check.
