#!/usr/bin/env bash
# Captures one scenario: starts the logging proxy, replays tools/scenarios/<name>.json in a
# headless realtime Rune that writes (--harness-writes), then stops the proxy.
# Needs tools/oracle-server.sh running on :4320.
# Usage: tools/capture.sh <scenario> [extra Rune args...]
set -euo pipefail
name="$1"; shift
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(dirname "$here")"
root="${ORACLE_ROOT:-/tmp/daisy-bloom-oracle}"
rune="${RUNE_BIN:-$(dirname "$repo")/target/dev-fast/opencode-desktop}"
out="$repo/contract/capture/$name.jsonl"
mkdir -p "$root/logs" "$root/shots"
rm -f "$out"
# A fresh Rune profile per run, so every scenario starts from first launch.
rm -rf "$root/rune"

bun "$here/capture-proxy.ts" --out "$out" > "$root/logs/proxy-$name.log" 2>&1 &
proxy=$!
trap 'kill $proxy 2>/dev/null' EXIT
sleep 1

HOME="$root/home" RUNE_DIRS_ROOT="$root/rune" OPENCODE_SERVER_PASSWORD="${OPENCODE_SERVER_PASSWORD:-oracle}" \
  "$rune" --realtime --script "$here/scenarios/$name.json" --snap "$root/shots/$name.png" \
  --server http://127.0.0.1:4321 --harness-writes "$@" > "$root/logs/rune-$name.log" 2>&1 || {
  echo "rune failed, see $root/logs/rune-$name.log" >&2
  exit 1
}
sleep 1
echo "$(wc -l < "$out") lines -> $out; screenshot $root/shots/$name.png"
