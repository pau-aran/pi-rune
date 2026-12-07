#!/usr/bin/env bash
# Daisy Bloom: installs Daisy Bloom for the current user on Linux, so the launcher (Walker) and the dock
# show it by name with the pi icon:
#   <prefix>/lib/daisy-bloom/daisy-bloom             the app (cargo's opencode-desktop)
#   <prefix>/lib/daisy-bloom/daisy-bloom-bridge      the compiled bridge, which the app starts from beside it
#   <prefix>/bin/daisy-bloom                     the command (a symlink)
#   <prefix>/share/applications/dev.pauaran.daisy-bloom.desktop
#   <prefix>/share/icons/hicolor/<size>/apps/daisy-bloom.png
# The prefix defaults to ~/.local. Without --binary it builds the dev-fast app first, using the
# local browser-engine feed under ${XDG_DATA_HOME:-~/.local/share}/daisy-bloom/browser-engine-feed if present.
set -euo pipefail

usage() {
  echo "usage: scripts/install-local.sh [--prefix DIR] [--binary PATH]" >&2
  exit 2
}

prefix=$HOME/.local
bin=""
while [[ $# -gt 0 ]]; do
  case $1 in
    --prefix) prefix=${2:?missing --prefix value}; shift 2 ;;
    --binary) bin=${2:?missing --binary value}; shift 2 ;;
    *) usage ;;
  esac
done

[[ $(uname -s) == Linux ]] || { echo "install-local: Linux only" >&2; exit 1; }
repo_root=$(realpath "$(dirname "$0")/..")
if [[ -z $bin ]]; then
  feed=${XDG_DATA_HOME:-$HOME/.local/share}/daisy-bloom/browser-engine-feed
  if [[ -z ${OPENCODE_BROWSER_ENGINE_SOURCE:-} && -f $feed/index.json ]]; then
    feed_index=$(realpath "$feed/index.json")
    feed_uri=${feed_index//%/%25}
    feed_uri=${feed_uri// /%20}
    export OPENCODE_BROWSER_ENGINE_SOURCE="file://$feed_uri"
    export OPENCODE_BROWSER_ENGINE_TRUST=local
  fi
  (cd "$repo_root" && OPENCODE_RUNE_EMBED_PLUGINS=1 cargo build --profile dev-fast -p opencode-desktop --no-default-features --features knobs,mcp)
  bin=${CARGO_TARGET_DIR:-$repo_root/target}/dev-fast/opencode-desktop
fi
bin=$(realpath "$bin")
version=$("$bin" --version)

lib=$prefix/lib/daisy-bloom
install -Dm755 "$bin" "$lib/daisy-bloom.new"
mv -f "$lib/daisy-bloom.new" "$lib/daisy-bloom"
bun run --cwd "$repo_root/bridge" compile -- --outfile "$lib/daisy-bloom-bridge"
mkdir -p "$prefix/bin"
ln -sfn "$lib/daisy-bloom" "$prefix/bin/daisy-bloom"

icons=$repo_root/apps/desktop/assets/icon
hicolor=$prefix/share/icons/hicolor
for size in 16 22 24 32 48 64 128 256; do
  install -Dm644 "$icons/linux/$size.png" "$hicolor/${size}x${size}/apps/daisy-bloom.png"
done
install -Dm644 "$icons/art-512.png" "$hicolor/512x512/apps/daisy-bloom.png"

# The build's own URL scheme, as `win_install::Product::from_build` names it from the channel
# that `--version` ends with: a local build's is daisy-bloom-dev.
channel=${version##*(}
channel=${channel%)}
case $channel in
  local | "") scheme=daisy-bloom-dev ;;
  stable | beta) scheme=daisy-bloom-$channel ;;
  *) scheme=daisy-bloom ;;
esac

# The window's app id (`apply_app_icon`) is dev.pauaran.daisy-bloom, so docks match it to this file.
desktop=$prefix/share/applications/dev.pauaran.daisy-bloom.desktop
mkdir -p "$(dirname "$desktop")"
cat > "$desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Daisy Bloom
Exec=$prefix/bin/daisy-bloom %u
Icon=daisy-bloom
StartupWMClass=dev.pauaran.daisy-bloom
Categories=Development;
Terminal=false
MimeType=x-scheme-handler/$scheme;
EOF

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q "$prefix/share/applications" || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1 && [[ -f $hicolor/index.theme ]]; then
  gtk-update-icon-cache -q -t -f "$hicolor" || true
fi
echo "install-local: $version installed as $prefix/bin/daisy-bloom"
