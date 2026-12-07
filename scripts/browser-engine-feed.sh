#!/usr/bin/env bash
# Daisy Bloom: builds the Linux CEF browser engine from this repo into a local file: feed
# (archive + index.json) so source builds install the engine without Anomaly's servers.
#
# Usage:
#   scripts/browser-engine-feed.sh [<feed-dir>]
#
# Default feed folder: ${XDG_DATA_HOME:-$HOME/.local/share}/daisy-bloom/browser-engine-feed
# Re-run after an upstream ENGINE_REVISION or CEF bump to publish the newer version into
# the same folder; the app installs the newer version beside the previous one.
set -euo pipefail

if [[ ${1:-} == -h || ${1:-} == --help ]]; then
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
fi
if [[ $# -gt 1 ]]; then
  echo "usage: scripts/browser-engine-feed.sh [<feed-dir>]" >&2
  exit 2
fi

[[ $(uname -s) == Linux ]] || { echo "browser-engine-feed: Linux only" >&2; exit 1; }
for cmd in curl jq tar strip zstd; do
  command -v "$cmd" >/dev/null 2>&1 || {
    echo "browser-engine-feed: missing required tool '$cmd'" >&2
    exit 1
  }
done

repo_root=$(cd "$(dirname "$0")/.." && pwd)
feed=${1:-"${XDG_DATA_HOME:-$HOME/.local/share}/daisy-bloom/browser-engine-feed"}
mkdir -p "$feed"
feed=$(cd "$feed" && pwd)

"$repo_root/apps/browser-engine/scripts/package-linux.sh" "$feed"

current=$(jq -er '.release.targets[].url' "$feed/index.json")
for archive in "$feed"/OpenCode-Browser-Engine-*.tar.zst; do
  [[ -e $archive ]] || continue
  [[ $(basename "$archive") == "$current" ]] || rm -f "$archive"
done

index_uri=$(jq -rn --arg p "$feed/index.json" '"file://" + ($p | split("/") | map(@uri) | join("/"))')
cat <<EOF

Build Daisy Bloom with this feed:
  export OPENCODE_BROWSER_ENGINE_SOURCE="$index_uri"
  export OPENCODE_BROWSER_ENGINE_TRUST=local
EOF
