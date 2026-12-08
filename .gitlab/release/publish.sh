#!/usr/bin/env bash
# publish.sh <artifacts>: uploads the Windows x64 artifacts to this project's generic package
# `daisy-bloom/<version>` and creates (or updates) the GitLab release for $CI_COMMIT_TAG with a
# link to each, plus SHA256SUMS.
#
# The project is private: the links need a signed-in user who can read it, and installed builds
# don't update themselves from it (the pipeline builds with channel `local`, the updater's off).
set -euo pipefail

cd "$1"
tag=${CI_COMMIT_TAG:?publish runs on a tag}
version=${tag#v}
api="$CI_API_V4_URL/projects/$CI_PROJECT_ID"
packages="$api/packages/generic/daisy-bloom/$version"
auth=(--header "JOB-TOKEN: $CI_JOB_TOKEN")

stem=Daisy-Bloom-$version-windows-x64
artifacts=("$stem-setup.exe" "$stem.zip" "$stem.tar.zst")
sha256sum -- "${artifacts[@]}" > SHA256SUMS
links='[]'
for file in "${artifacts[@]}" SHA256SUMS; do
  curl -fsS --retry 3 "${auth[@]}" --upload-file "$file" "$packages/$file" > /dev/null
  links=$(jq --arg name "$file" --arg url "$packages/$file" '. + [{name: $name, url: $url, link_type: (if ($name | test("\\.(exe|zip|tar\\.zst)$")) then "package" else "other" end)}]' <<< "$links")
  echo "uploaded $file"
done

# A re-run finds its release already there: the uploads above replaced its files, its links stay.
if curl -fsS "${auth[@]}" "$api/releases/$tag" > /dev/null 2>&1; then
  echo "Release $tag exists; its files were replaced."
  exit 0
fi
jq -n --arg tag "$tag" --arg name "Daisy Bloom $tag" --argjson links "$links" \
  '{tag_name: $tag, name: $name, description: "Daisy Bloom \($tag) for Windows x64. Run setup to install, or extract the ZIP to run in place; SHA256SUMS lists every file'"'"'s hash.", assets: {links: $links}}' |
  curl -fsS --retry 3 "${auth[@]}" --header "Content-Type: application/json" --data @- "$api/releases" > /dev/null
echo "Created release $tag."
