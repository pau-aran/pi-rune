#!/usr/bin/env bash
# Runs OpenCode from source at the rev Rune targets, isolated under /tmp/daisy-bloom-oracle.
# Usage: tools/oracle-server.sh   (foreground; port 4320, password "oracle")
# The global config points provider "lmstudio" at tools/fake-llm.ts on :4322, a scripted model,
# and makes it the build agent's model, so prompts run without credentials.
set -euo pipefail
src="${OPENCODE_SRC:-$HOME/dev/refs/anomalyco_opencode}"
root="${ORACLE_ROOT:-/tmp/daisy-bloom-oracle}"
export XDG_STATE_HOME="$root/state" XDG_DATA_HOME="$root/data" XDG_CONFIG_HOME="$root/config" XDG_CACHE_HOME="$root/cache"
export OPENCODE_SERVER_PASSWORD="${OPENCODE_SERVER_PASSWORD:-oracle}"
mkdir -p "$XDG_STATE_HOME" "$XDG_DATA_HOME" "$XDG_CONFIG_HOME/opencode" "$XDG_CACHE_HOME"
echo '{ "providers": { "lmstudio": { "settings": { "baseURL": "http://127.0.0.1:4322/v1" } } }, "agents": { "build": { "model": "lmstudio/scripted" } } }' > "$XDG_CONFIG_HOME/opencode/opencode.json"
# A neutral home keeps the user's shell config out of captured terminals. The working directory
# stays packages/cli, as Rune's OPENCODE_DESKTOP_CLI_DEV sidecar runs it (Bun reads JSX settings there).
export HOME="$root/home" SHELL=/bin/sh
mkdir -p "$HOME"
exec bun run --cwd "$src/packages/cli" src/index.ts serve --hostname 127.0.0.1 --port "${ORACLE_PORT:-4320}"
