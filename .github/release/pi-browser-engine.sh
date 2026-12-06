#!/usr/bin/env bash
# pi-browser-engine.sh <os> <arch> <out>: builds the browser engine for <os>-<arch> (linux or
# windows, x64 or arm64) the way Anomaly's release.yml splits it, into <out>:
#
#   OpenCode-Browser-CEF-<cef>-<os>-<arch>.tar.zst                   target <os>-<arch>-cef
#   OpenCode-Browser-Engine-Wrapper-<cef>.<rev>-<os>-<arch>.tar.zst  target <os>-<arch>-wrapper
#   browser-engine-<os>-<arch>.json   those targets, which pi-release.yml's publish job merges into
#                                     the release's browser-engine.json
#
# and appends to $GITHUB_ENV the engine source and SHA-256 pins the app is then built with
# (crates/browser-pane/src/source.rs). Unsigned: the pins are the trust rule.
#
# The CEF archive is the latest release's when that one has the same CEF build, so its hash stays
# the same: installed apps keep their cached CEF and download only the wrapper.
set -euo pipefail

os=$1
arch=$2
out=$3
target="$os-$arch"
releases="https://github.com/$GITHUB_REPOSITORY/releases"
if [ "$os" = windows ]; then out=$(cygpath -u "$out"); fi
mkdir -p "$out"
out=$(cd "$out" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cef=$(grep -A1 '^name = "cef-dll-sys"$' apps/browser-engine/Cargo.lock | sed -n 's/^version = ".*+\(.*\)"$/\1/p')
revision=$(sed -n 's/^pub const ENGINE_REVISION: u32 = \([0-9]*\);$/\1/p' crates/browser-pane/src/installer.rs)
[[ $cef =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $revision =~ ^[0-9]+$ ]] || { echo "::error::Can't read the CEF build or ENGINE_REVISION." >&2; exit 1; }
cef_name="OpenCode-Browser-CEF-$cef-$target.tar.zst"
wrapper_name="OpenCode-Browser-Engine-Wrapper-$cef.$revision-$target.tar.zst"

sha() { sha256sum "$1" | cut -c1-64; }

build() {
  if [ "$os" = linux ]; then
    bash apps/browser-engine/scripts/package-linux.sh --arch "$arch" --component "$1" "$work"
  else
    pwsh -NoProfile -File apps/browser-engine/scripts/package-windows.ps1 -Arch "$arch" -Component "${1^}" -Out "$(cygpath -w "$work")"
  fi
}

latest=$(curl -fsSL --retry 3 "$releases/latest/download/browser-engine.json" 2>/dev/null || true)
want=$(jq -r --arg t "$target-cef" --arg name "$cef_name" '.release.targets[$t] | select(.url == $name) | .sha256' <<< "$latest" 2>/dev/null || true)
if [[ $want =~ ^[0-9a-f]{64}$ ]] && curl -fsSL --retry 3 -o "$out/$cef_name" "$releases/latest/download/$cef_name" && [ "$(sha "$out/$cef_name")" = "$want" ]; then
  echo "Reusing the latest release's $cef_name."
else
  rm -f "$out/$cef_name"
  build cef
  mv "$work/$cef_name" "$out/"
fi
build wrapper
mv "$work/$wrapper_name" "$out/"

entry() {
  jq -n --arg url "$1" --argjson size "$(stat -c %s "$out/$1")" --arg sha "$(sha "$out/$1")" '{url: $url, size: $size, sha256: $sha}'
}
jq -n --arg version "$cef-$revision" --arg t "$target" --argjson cef "$(entry "$cef_name")" --argjson wrapper "$(entry "$wrapper_name")" \
  '{version: $version, targets: {($t + "-cef"): $cef, ($t + "-wrapper"): $wrapper}}' > "$out/browser-engine-$target.json"

{
  echo "OPENCODE_BROWSER_ENGINE_SOURCE=$releases/download/$GITHUB_REF_NAME/browser-engine.json"
  echo "OPENCODE_BROWSER_ENGINE_TRUST=sha256:$(sha "$out/$wrapper_name")"
  echo "OPENCODE_BROWSER_CEF_TRUST=sha256:$(sha "$out/$cef_name")"
} >> "$GITHUB_ENV"
cat "$out/browser-engine-$target.json"
