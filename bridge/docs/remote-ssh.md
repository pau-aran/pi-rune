# Remote SSH: the bridge on another machine

Settings › Servers › Add server › "Add SSH server" (`../plugins/ssh/`) connects Daisy Bloom to the Daisy Bloom bridge on a host you reach with `ssh`. This page says how the bridge gets there. The plugin follows upstream's design (OpenCode Desktop's `remote-cli.ts` and `bootstrap.ts`) and changes only what runs on the host.

## What the host needs

- A POSIX `sh`, `uname` and `gzip`. The host downloads nothing: the app uploads the bridge over the `ssh` connection.
- Linux or macOS, x64 or arm64 (glibc or musl).
- **Pi**, as `pi` on the `PATH` of a login shell (`sh -l`). The bridge starts Pi there with the host's own settings, providers and sessions (`~/.pi/agent`). Set up providers on the host with `pi` itself (`pi auth login ...` or `/login`).

The host needs neither Bun nor Node for the bridge: it is one compiled executable.

## Where the bridge comes from

Daisy Bloom's releases are private, so the host can't download anything from them. Instead each installer ships the standalone bridge (`bun run --cwd bridge compile`, see `scripts/compile.ts`), gzipped, for the hosts it can set up, in an `ssh-bridges/` folder beside its own bridge:

```
ssh-bridges/daisy-bloom-bridge-<target>.gz
```

The installers ship `linux-x64-baseline` and `linux-arm64` (`bridge/scripts/ssh-bridges.ts`). For another platform, or a development build, put the file in `<data>/ssh-bridges/` (the app's data folder), which the app checks first (`App.SshBridge`).

`<target>` is what upstream's probe prints: `linux-x64-baseline`, `linux-arm64`, `linux-x64-baseline-musl`, `linux-arm64-musl`, `darwin-x64-baseline`, `darwin-arm64` (Bun's `bun-<target>`).

On connect, the plugin runs on the host, over the same `ssh` connection:

1. **Discover**: if `~/.daisy-bloom/ssh/service.json` names a bridge whose process is alive, use it, whatever its version (as upstream reuses a running service).
2. **Install**, if `~/.daisy-bloom/ssh/<version>/daisy-bloom-bridge` is missing: probe the platform, stream the app's gzipped bridge for it into `ssh host 'sh -c …'` (`ProcessSpec.stdinFile`), unpack it into a temporary file, check it runs (`--version`), and move it into place.
3. **Start**: `nohup ~/.daisy-bloom/ssh/<version>/daisy-bloom-bridge serve --service --service-file ~/.daisy-bloom/ssh/service.json`, detached, logging to `~/.daisy-bloom/ssh/bridge.log`, then wait for the registration.
4. Read the registration (`url`, `password`, `pid`), forward a free local port to it with `ssh -L`, and wait for `/api/info`.

The bridge keeps running on the host after Daisy Bloom disconnects, like upstream's service; the next connect reuses it. Stop it with `kill $(sed -n 's/.*"pid":\([0-9]*\).*/\1/p' ~/.daisy-bloom/ssh/service.json)`.

On hosts where systemd-logind kills a user's processes at logout (`KillUserProcesses=yes`), the bridge stops when the `ssh` session ends; the next connect starts it again.

`--service-file` keeps the registration out of `$XDG_STATE_HOME/opencode/`, where the host's own OpenCode (or a local Daisy Bloom) keeps its `service.json`. The bridge's own state (`projects.sqlite`) is the host's usual `$XDG_STATE_HOME/daisy-bloom/`.

## How the version is matched

`<version>` is the version Daisy Bloom's own bridge reports (`Server.Version()`), which a release build bakes in from the tag (`OPENCODE_RUNE_VERSION`). So a release of Daisy Bloom installs the bridge of the same release on the host, and several app versions keep their own bridge side by side under `~/.daisy-bloom/ssh/`.

The bridges an installer ships come from the same build, so they always match. For a development build (`local` or `0.0.0-git-<rev>`), compile one into the data folder:

```sh
bun run --cwd bridge compile -- --target bun-linux-x64-baseline --outfile /tmp/daisy-bloom-bridge-linux-x64-baseline
gzip -9 /tmp/daisy-bloom-bridge-linux-x64-baseline   # then move the .gz to <data>/ssh-bridges/
```

Without a bridge for the host's platform, the connect fails as `unpublished` and names the platform.

## Checked end to end (2026-12-03)

The host was a Docker container (`node:22-bookworm`, `openssh-server`, Pi 1.7.0 from npm, a `models.json` provider pointing at `tools/fake-llm.ts`), reached as `ssh -F <config> <alias>` with a throwaway key; the bridge was a `bun-linux-x64-baseline` compile installed by the install script from a local HTTP server. In a dev build of Daisy Bloom (`--server` to a local bridge reporting the same version):

- Settings › Servers › Add server › Add SSH server added the host; it showed ready, and after a relaunch it reconnected by itself to the bridge left running.
- Home › the host › add project listed the host's home folder and opened `~/proj`.
- A prompt ran in Pi on the host (its session file is under the host's `~/.pi/agent/sessions/`, the read tool read the host's file).
- A terminal tab opened a shell on the host as its user, in `~/proj`.
- With a version that has no release, the connect fails as `unpublished` (GitHub's 404) and does not retry.

Known gap: a session tab restored at launch, before the SSH server has reconnected, stays empty (model "unknown"); opening the session again from the sidebar loads it.

## Considered and not chosen

- **Bun and the bridge's source on the host** (a git checkout or tarball, `bun install`, `bun run src/index.ts`): the user would have to install Bun on every host, and the host needs network access to npm.
- **Upload the app's own bridge over `ssh`**: the app's bridge is built for the app's platform (a Windows app cannot run its `.exe` on a Linux host), and plugins cannot read files beside the app.

## WSL

Upstream's `wsl` plugin (off in `../plugins/daisy-bloom-skip.txt`) finds OpenCode in a WSL distribution and runs `opencode serve --hostname 0.0.0.0 --port <port>` in the foreground with a password it picks, with no tunnel. For Daisy Bloom it could reuse the probe and install scripts from `../plugins/ssh/command.js` (run through `wsl.exe -d <distro> sh -l -s` instead of `ssh`) to put the release bridge in the distro. Running it in the foreground would also need the bridge to take a password outside `--service` mode, which it does not today.
