#!/usr/bin/env bash
# engines.sh <env-file>: writes to <env-file> (a dotenv the build job receives) where the app
# installs its browser and Office engines from, and the SHA-256 pins it trusts them by
# (crates/browser-pane/src/source.rs, features/office/src/engine/source.rs).
#
# Both engines are this fork's builds of the revisions this checkout accepts
# (crates/browser-pane/src/installer.rs ENGINE_REVISION,
# features/office/src/engine/installer.rs OFFICE_ENGINE_REVISION), one GitHub release per revision
# on pau-aran/pi-rune (published by the engines workflow there), so an installed app keeps
# finding its own revision. Fails when a revision isn't published there yet.
set -euo pipefail

env_file=$1
releases=https://github.com/pau-aran/pi-rune/releases/download

# index <name> <tag> <file> <revision>: the published index of that revision, or a failure.
index() {
  local name=$1 url=$releases/$2/$3 want=$4 json version
  if ! json=$(curl -fsSL --retry 3 "$url"); then
    echo "The $name engine revision $want isn't published at $url." >&2
    echo "Run the engines workflow on GitHub (pau-aran/pi-rune) for revision $want, then run this pipeline again." >&2
    return 1
  fi
  version=$(jq -er '.release.version' <<< "$json")
  if [ "${version##*[.-]}" != "$want" ]; then
    echo "$url lists the $name engine $version, not revision $want." >&2
    return 1
  fi
  echo "$name engine $version from $url." >&2
  echo "$json"
}

# pin <json> <target>: the sha256 trust rule for that target's archive.
pin() {
  local sha
  sha=$(jq -er --arg t "$2" '.release.targets[$t].sha256' <<< "$1") && [[ $sha =~ ^[0-9a-f]{64}$ ]] || {
    echo "The index has no SHA-256 for $2." >&2
    return 1
  }
  echo "sha256:$sha"
}

browser=$(sed -n 's/^pub const ENGINE_REVISION: u32 = \([0-9]*\);$/\1/p' crates/browser-pane/src/installer.rs)
office=$(sed -n 's/^pub const OFFICE_ENGINE_REVISION: u32 = \([0-9]*\);$/\1/p' features/office/src/engine/installer.rs)
[[ $browser =~ ^[0-9]+$ && $office =~ ^[0-9]+$ ]] || { echo "Can't read ENGINE_REVISION or OFFICE_ENGINE_REVISION." >&2; exit 1; }

browser_json=$(index browser "browser-engine-r$browser" browser-engine.json "$browser")
office_json=$(index Office "office-engine-r$office" office-engine.json "$office")
wrapper_trust=$(pin "$browser_json" windows-x64-wrapper)
cef_trust=$(pin "$browser_json" windows-x64-cef)
office_trust=$(pin "$office_json" windows-x64)
{
  echo "OPENCODE_BROWSER_ENGINE_SOURCE=$releases/browser-engine-r$browser/browser-engine.json"
  echo "OPENCODE_BROWSER_ENGINE_TRUST=$wrapper_trust"
  echo "OPENCODE_BROWSER_CEF_TRUST=$cef_trust"
  echo "OPENCODE_OFFICE_ENGINE_SOURCE=$releases/office-engine-r$office/office-engine.json"
  echo "OPENCODE_OFFICE_ENGINE_TRUST=$office_trust"
} > "$env_file"
cat "$env_file"
