#!/usr/bin/env bash
# pi-publish-feed.sh <artifacts> <site>: writes Daisy Bloom's update feed for the GitHub release
# $GITHUB_REF_NAME (v<version>) into <site>/release, the folder GitHub Pages serves as
# https://pau-aran.github.io/pi-rune/release (features/updater/src/protocol.rs, DEFAULT_SERVICE_URL):
#
#   opencode/desktop-rune/dev.json           the manifest (Anomaly Release protocol v1) the updater reads
#   opencode/desktop-rune/dev.json.sig       its ed25519 signature (64 raw bytes) with $DAISY_BLOOM_UPDATE_KEY
#   opencode/desktop-rune/dev/<target>/      redirects to the release's download of <target>, which
#                                            the updater opens when it can't install in place
#
# The targets point at the GitHub release's assets in <artifacts> (as pi-release.yml names them).
# $DAISY_BLOOM_UPDATE_KEY is the PEM ed25519 private key whose public half is
# features/updater/src/feed.rs FEED_PUBLIC_KEY; a different key fails here, not on every install.
set -euo pipefail

artifacts=$1
site=$2
tag=$GITHUB_REF_NAME
version=${tag#v}
repo=$GITHUB_REPOSITORY
: "${DAISY_BLOOM_UPDATE_KEY:?set the DAISY_BLOOM_UPDATE_KEY secret (PEM ed25519 private key)}"

key=$(mktemp)
trap 'rm -f "$key"' EXIT
printf '%s\n' "$DAISY_BLOOM_UPDATE_KEY" > "$key"
have=$(openssl pkey -in "$key" -pubout -outform DER | tail -c 32 | od -An -tx1 | tr -d ' \n')
want=$(sed -n '/FEED_PUBLIC_KEY: \[u8; 32\] = \[/,/\];/p' features/updater/src/feed.rs | grep -o '0x[0-9a-f]\{2\}' | sed 's/0x//' | tr -d '\n')
[ "$have" = "$want" ] || { echo "::error::DAISY_BLOOM_UPDATE_KEY's public key ($have) isn't feed.rs FEED_PUBLIC_KEY ($want)." >&2; exit 1; }

dir="$site/release/opencode/desktop-rune"
mkdir -p "$dir"
download="https://github.com/$repo/releases/download/$tag"

# target name -> the release asset it installs from
declare -A assets=()
for arch in x64 arm64; do
  assets[windows-$arch-zst]="Daisy-Bloom-$version-windows-$arch.tar.zst"
  assets[windows-$arch]="Daisy-Bloom-$version-windows-$arch.zip"
  assets[linux-$arch-appimage]="Daisy-Bloom-$version-linux-$arch.AppImage"
  assets[linux-$arch-deb]="Daisy-Bloom-$version-linux-$arch.deb"
  assets[linux-$arch-rpm]="Daisy-Bloom-$version-linux-$arch.rpm"
done
targets='{}'
for target in "${!assets[@]}"; do
  file="$artifacts/${assets[$target]}"
  [ -f "$file" ] || { echo "::error::Missing $file for target $target." >&2; exit 1; }
  targets=$(jq --arg t "$target" --arg url "$download/${assets[$target]}" --argjson size "$(stat -c %s "$file")" --arg sha "$(sha256sum "$file" | cut -c1-64)" \
    '.[$t] = {url: $url, size: $size, sha256: $sha}' <<< "$targets")
done

jq -n --arg version "$version" --arg notes "https://github.com/$repo/releases/tag/$tag" --argjson sequence "$(date +%s)" --argjson targets "$targets" \
  '{schema: 1, app: "opencode", artifact: "desktop-rune", channel: "dev", sequence: $sequence,
    release: {version: $version, notes_url: $notes, rollout_percent: 100, targets: $targets}}' > "$dir/dev.json"
openssl pkeyutl -sign -rawin -inkey "$key" -in "$dir/dev.json" -out "$dir/dev.json.sig"

# The download links the updater opens: Linux's packages and Windows' setup.
links=()
for arch in x64 arm64; do
  for format in appimage deb rpm; do
    links+=("linux-$arch-$format ${assets[linux-$arch-$format]}")
  done
  links+=("windows-$arch-setup Daisy-Bloom-$version-windows-$arch-setup.exe")
done
for link in "${links[@]}"; do
  read -r target asset <<< "$link"
  [ -f "$artifacts/$asset" ] || { echo "::error::Missing $artifacts/$asset for link $target." >&2; exit 1; }
  mkdir -p "$dir/dev/$target"
  printf '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=%s"><a href="%s">%s</a>\n' \
    "$download/$asset" "$download/$asset" "$asset" > "$dir/dev/$target/index.html"
done

cat "$dir/dev.json"
