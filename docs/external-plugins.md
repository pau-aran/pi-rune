# Plugins in their own repository

A Daisy Bloom plugin does not have to live in this repository. It is a folder of Psychoscript sources and a `plugin.toml`; the app loads it from disk, with no build step and no change to Daisy Bloom. This page covers developing one in a repository of its own and installing it. How to write the plugin itself is in [`writing-a-plugin.md`](../crates/opencode-plugin-spec/docs/writing-a-plugin.md); the API is in [`api.md`](../crates/opencode-plugin-spec/docs/api.md).

## Plugin or Pi extension

| You want | Build | Lives in | Installed with |
|---|---|---|---|
| UI in the app: a pane, dialog, settings page, command, toast | A plugin | The app | A plugin folder (below) |
| A tool the model calls during a turn, or a hook on Pi's events | A Pi extension (TypeScript) | The Pi process | `pi install <source>` |
| Both | One of each, talking through `pi.*` events | Both | Both |

A Pi extension reaches the app only through the bridge: `ui.select`, `confirm`, `input` and `editor` become forms, `ui.notify` a toast, and `setWidget`, `setTitle` and `pi.sendMessage` become `pi.*` events a plugin can draw ([`bridge/docs/extensions.md`](../bridge/docs/extensions.md)). Most integrations (a ticket list, a status pane, a viewer) need only the plugin.

## Repository layout

```text
my-plugin/
  plugin.toml
  init.js            # window half
  app.js             # optional app half (processes, server sources, menu bar)
  *.js               # local modules, required as @self/<name>
  locales/en.json    # optional
  icons/*.svg        # optional
  tsconfig.json      # editor only: copied from this repo's plugins/
  types/             # editor only: copied from this repo's plugins/types/
  opencode.d.ts      # editor only: copied from this repo's plugins/
```

External plugins can use CommonJS or ES modules in `.js`, `.ts`, `.tsx`, and `.jsx` files. Set `entry` (and the optional `app` entry) in `plugin.toml`, or leave `entry` out to use the first available of `init.js`, `init.ts`, `init.tsx`, and `init.jsx`. Use a `.ts` or `.tsx` entry for a half that imports TypeScript modules.

The trust hash covers the manifest, script sources (excluding `.d.ts`), JSON, catalogs, and plugin icons outside hidden directories. Keep `node_modules/`, a Pi extension's sources, or anything large out of the plugin folder: put the plugin in a subfolder (`plugin/`) when the repository holds more than the plugin.

For type checking outside this repository, copy `plugins/opencode.d.ts`, `plugins/types/` and `plugins/tsconfig.json` next to the plugin, point the `include` globs at its files, and run:

```sh
tsc --noEmit -p tsconfig.json
```

Copy them again when you target a newer `contract`. They are generated from `contract.json` (`cargo run -p opencode-plugin-spec -- --write`).

## Run it while you develop

```sh
daisy-bloom --plugin-dir ~/dev/my-plugin --plugin-hot
```

- `--plugin-dir` takes one plugin folder or a folder of plugin folders, for this launch only. It runs without asking for trust.
- `--plugin-hot` reloads the plugin in place when a file is saved. A debug build (`cargo run -p opencode-desktop -- --plugin-dir ...`) reloads without it.
- `--plugin-index` prints every plugin, where it ran from, its state and what it contributed.
- `console.warn(...)` and errors go to the plugin console (the `debug` plugin shows it).

The binary is `daisy-bloom` when installed with `scripts/install-local.sh`, and `target/<profile>/opencode-desktop` when built with Cargo ([`building.md`](building.md)).

## Install it for every launch

In **Settings › Extensions › Plugins**, choose **Install from folder** or **Install from Git link**. **Update** fetches a Git-installed plugin again; **Uninstall** removes the installed copy. **Inspect** shows the live Plugin Inspector, and the plugin row shows heap usage when available.

You can also put the folder, or a symlink to it, in the app's data folder under `plugins/<id>/`:

| Build | Linux | Windows | macOS |
|---|---|---|---|
| Release | `~/.local/share/daisy-bloom/plugins/` | `%APPDATA%\daisy-bloom\plugins\` | `~/Library/Application Support/daisy-bloom/plugins/` |
| Debug | `~/.local/share/daisy-bloom.debug/plugins/` | `%APPDATA%\daisy-bloom.debug\plugins\` | `~/Library/Application Support/daisy-bloom.debug/plugins/` |

Stable and beta builds use `daisy-bloom.stable` and `daisy-bloom.beta`; `RUNE_DIRS_ROOT=<root>` moves all of them under `<root>` (`apps/desktop/src/workspace/system/dirs.rs`). Linux follows `$XDG_DATA_HOME`.

```sh
mkdir -p ~/.local/share/daisy-bloom/plugins
ln -s ~/dev/my-plugin ~/.local/share/daisy-bloom/plugins/my-plugin
```

- The first launch asks *Enable plugin "<name>"?*. The answer holds for the files as they are (SHA-256); any change asks again.
- Settings › Extensions › Plugins has Reload and a switch to turn it off.
- An installed plugin cannot take a built-in's `id`. To replace a built-in, use `plugins-override/<id>/` in the config folder (`~/.config/daisy-bloom/` on Linux, the data folder on Windows and macOS).
- If you run the Windows build, use the Windows folder: a plugin under WSL's `~/.local/share` is not seen by it.

## Share it

There is no registry. Teammates clone the repository and link or copy the plugin folder into their `plugins/` folder as above. A paired Pi extension installs separately with `pi install`, from a local folder or `git:` source.

## Secrets

Keep tokens out of `Store` and out of the repository. Use the `Secrets` service (OS keyring, namespaced per plugin, fails closed when no keyring is available) and check `Secrets.Available()` first.
