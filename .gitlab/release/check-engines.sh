#!/usr/bin/env bash
# check-engines.sh: fails unless Anomaly's published browser and Office engines are the revisions
# this checkout accepts (crates/browser-pane/src/installer.rs ENGINE_REVISION,
# features/office/src/engine/installer.rs OFFICE_ENGINE_REVISION).
#
# GitLab releases install both engines from anoma.ly, which serves only its newest build. A
# release whose revision differs could never install them: merge upstream/dev first.
set -euo pipefail

check() {
  local name=$1 url=$2 want=$3
  local version
  version=$(curl -fsSL --retry 3 "$url" | jq -er '.release.version')
  if [ "${version##*[.-]}" != "$want" ]; then
    echo "anoma.ly serves the $name engine $version, revision ${version##*[.-]}; this checkout accepts revision $want." >&2
    echo "Merge upstream/dev (it moves the revision with the engine) and tag again." >&2
    return 1
  fi
  echo "$name engine $version matches revision $want."
}

browser=$(sed -n 's/^pub const ENGINE_REVISION: u32 = \([0-9]*\);$/\1/p' crates/browser-pane/src/installer.rs)
office=$(sed -n 's/^pub const OFFICE_ENGINE_REVISION: u32 = \([0-9]*\);$/\1/p' features/office/src/engine/installer.rs)
check browser https://anoma.ly/release/opencode-rune/browser-engine/stable.json "$browser"
check Office https://anoma.ly/release/opencode-rune/office-engine/stable.json "$office"
