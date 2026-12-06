#!/usr/bin/env bash
# pi-office-engine.sh <os> <arch> <out>: builds the Office engine (apps/office-engine) for
# <os>-<arch> (linux or windows, x64 or arm64) into <out>:
#
#   OpenCode-Office-Engine-<bo>.<rev>-<os>-<arch>.tar.zst   target <os>-<arch>
#   office-engine-<os>-<arch>.json   that target, which pi-release.yml's publish job merges into
#                                    the release's office-engine.json
#
# and appends to $GITHUB_ENV the engine source and SHA-256 pin the app is then built with
# (features/office/src/engine/source.rs). Unsigned: the pin is the trust rule.
set -euo pipefail

os=$1
arch=$2
out=$3
target="$os-$arch"
if [ "$os" = windows ]; then out=$(cygpath -u "$out"); fi
mkdir -p "$out"
out=$(cd "$out" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

if [ "$os" = linux ]; then
  bash apps/office-engine/scripts/package-linux.sh --arch "$arch" "$work"
else
  pwsh -NoProfile -File apps/office-engine/scripts/package-windows.ps1 -Arch "$arch" -Out "$(cygpath -w "$work")"
fi

entry=$(jq -c --arg t "$target" '{version: .release.version, targets: {($t): .release.targets[$t]}}' "$work/index.json")
name=$(jq -er --arg t "$target" '.targets[$t].url' <<< "$entry")
mv "$work/$name" "$out/"
sha=$(sha256sum "$out/$name" | cut -c1-64)
[ "$sha" = "$(jq -r --arg t "$target" '.targets[$t].sha256' <<< "$entry")" ] || { echo "::error::$name doesn't match its index." >&2; exit 1; }
jq . <<< "$entry" > "$out/office-engine-$target.json"

{
  echo "OPENCODE_OFFICE_ENGINE_SOURCE=https://github.com/$GITHUB_REPOSITORY/releases/download/$GITHUB_REF_NAME/office-engine.json"
  echo "OPENCODE_OFFICE_ENGINE_TRUST=sha256:$sha"
} >> "$GITHUB_ENV"
cat "$out/office-engine-$target.json"
