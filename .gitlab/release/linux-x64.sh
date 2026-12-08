#!/usr/bin/env bash
# linux-x64.sh <out>: builds Daisy Bloom for Linux x64 into <out> as AppImage, .deb and .rpm
# (apps/desktop/scripts/package-linux.sh).
#
# Linux release builds take Anomaly's browser and Office engines only by SHA-256
# (crates/browser-pane/src/source.rs, features/office/src/engine/source.rs), so this pins the
# builds anoma.ly serves now. check-engines.sh has already checked their revisions. anoma.ly keeps
# only its newest build: once it publishes another, this release can't install an engine it hasn't
# installed already, until the next release pins the new one.
#
# Env: OPENCODE_RUNE_VERSION and OPENCODE_RUNE_BUILD_CHANNEL (the pipeline sets both).
set -euo pipefail

out=$1

pin() {
  curl -fsSL --retry 3 "https://anoma.ly/release/opencode-rune/$1/stable.json" | jq -er --arg t "$2" '.release.targets[$t].sha256'
}
OPENCODE_BROWSER_ENGINE_TRUST="sha256:$(pin browser-engine linux-x64-wrapper)"
OPENCODE_BROWSER_CEF_TRUST="sha256:$(pin browser-engine linux-x64-cef)"
OPENCODE_OFFICE_ENGINE_TRUST="sha256:$(pin office-engine linux-x64)"
export OPENCODE_BROWSER_ENGINE_TRUST OPENCODE_BROWSER_CEF_TRUST OPENCODE_OFFICE_ENGINE_TRUST

cargo build --locked --profile release-quick -p opencode-desktop
bash apps/desktop/scripts/package-linux.sh target/release-quick/opencode-desktop "$out"
ls -l "$out"
