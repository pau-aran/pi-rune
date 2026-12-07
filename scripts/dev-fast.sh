#!/usr/bin/env bash
# Fast edit-compile-run loop for OpenCode (Rune) on macOS/Linux.
# Uses the `dev-fast` profile (no DWARF, 64 codegen units), skips optional stories and
# the office feature crate via `--no-default-features --features knobs,mcp`, and enables plugin hot reload.
#
# Usage:
#   scripts/dev-fast.sh [app args...]
#   OPENCODE_DEV_OFFICE=1 scripts/dev-fast.sh [app args...]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

FEATURES="knobs,mcp"
if [ "${OPENCODE_DEV_OFFICE:-0}" = "1" ]; then
  FEATURES="knobs,mcp,office"
fi

# Daisy Bloom: pick up the local Linux browser-engine feed built by scripts/browser-engine-feed.sh
# when present, matching scripts/install-local.sh (otherwise Linux DEV_TRUST is empty and
# Browser.Available() is false).
if [ "$(uname -s)" = "Linux" ] && [ -z "${OPENCODE_BROWSER_ENGINE_SOURCE:-}" ] && [ -z "${OPENCODE_BROWSER_ENGINE_TRUST:-}" ]; then
  FEED="${XDG_DATA_HOME:-$HOME/.local/share}/daisy-bloom/browser-engine-feed"
  if [ -f "$FEED/index.json" ]; then
    FEED_INDEX="$(realpath "$FEED/index.json")"
    FEED_URI="${FEED_INDEX//%/%25}"
    FEED_URI="${FEED_URI// /%20}"
    export OPENCODE_BROWSER_ENGINE_SOURCE="file://$FEED_URI"
    export OPENCODE_BROWSER_ENGINE_TRUST=local
  fi
fi

cargo build \
  --profile dev-fast \
  -p opencode-desktop \
  --no-default-features \
  --features "$FEATURES"

# Daisy Bloom: the dev build runs under its own name, as the installed app does (cargo's stays
# opencode-desktop to keep upstream merges small).
OUT="${CARGO_TARGET_DIR:-$ROOT/target}/dev-fast"
cp -f "$OUT/opencode-desktop" "$OUT/daisy-bloom"
exec "$OUT/daisy-bloom" --live --plugin-hot "$@"
