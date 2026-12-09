#!/usr/bin/env bash
# windows-x64.sh <out>: cross-builds Daisy Bloom for Windows x64 on a Linux runner into <out>:
#
#   Daisy-Bloom-<version>-windows-x64.tar.zst     the install folder (daisy-bloom.exe, the bridge,
#                                                 the toasts' icon, the licences)
#   Daisy-Bloom-<version>-windows-x64.zip         the same folder, to run in place
#   Daisy-Bloom-<version>-windows-x64-setup.exe   the setup, with the .tar.zst embedded
#
# GitLab has Linux runners only, so this does what apps/installer/scripts/package.ps1 does on
# Windows (one-file exe, every language embedded) with:
# - Microsoft's CRT and Windows SDK from `xwin`, which accepts their licence (`--accept-license`);
# - clang-cl for the C code, lld-link for the links, llvm-rc for the exe's resources;
# - Ghostty's terminal library built here with zig and that SDK (ZIG_LIBC). Its vendored
#   translate-c takes libc paths only from `--libc=`, which Ghostty's build never passes, so it is
#   patched to read ZIG_LIBC too; the terminal crate then links the result (GHOSTTY_VT_LIB).
#
# Env: OPENCODE_RUNE_VERSION and OPENCODE_RUNE_BUILD_CHANNEL (the pipeline sets both), and the
# engine sources and pins from engines.sh; without them the app would fall back to anoma.ly.
set -euo pipefail
: "${OPENCODE_BROWSER_ENGINE_SOURCE:?}" "${OPENCODE_BROWSER_ENGINE_TRUST:?}" "${OPENCODE_BROWSER_CEF_TRUST:?}"
: "${OPENCODE_OFFICE_ENGINE_SOURCE:?}" "${OPENCODE_OFFICE_ENGINE_TRUST:?}"

out=$(mkdir -p "$1" && cd "$1" && pwd)
version=${OPENCODE_RUNE_VERSION:?}
triple=x86_64-pc-windows-msvc
tools=$(mktemp -d)
trap 'rm -rf "$tools"' EXIT

# LLVM's MSVC-compatible tools, under the names cc-rs, winresource and rustc look for.
llvm=$(ls -d /usr/lib/llvm-*/bin | sort -V | tail -1)
export PATH=$llvm:$PATH
# Ubuntu's clang package may ship clang without the clang-cl driver name.
if ! command -v clang-cl > /dev/null; then
  ln -s "$(command -v clang)" "$tools/clang-cl"
  export PATH=$tools:$PATH
fi
for tool in clang-cl lld-link llvm-lib llvm-rc; do
  command -v "$tool" > /dev/null || { echo "Missing Windows cross-build tool: $tool" >&2; exit 1; }
done

# Microsoft's CRT and SDK headers and libraries (with lower-case links for case-sensitive file systems).
xwin=$tools/xwin
# xwin renames unpacked files into the output, so its cache must be on the same filesystem.
xwin --accept-license --cache-dir "$tools/xwin-cache" splat --output "$xwin"
crt_inc=$xwin/crt/include
crt_lib=$xwin/crt/lib/x86_64
sdk_inc=$xwin/sdk/include
sdk_lib=$xwin/sdk/lib
inc="/imsvc $crt_inc /imsvc $sdk_inc/ucrt /imsvc $sdk_inc/um /imsvc $sdk_inc/shared /imsvc $sdk_inc/winrt"
export CC_x86_64_pc_windows_msvc=clang-cl CXX_x86_64_pc_windows_msvc=clang-cl AR_x86_64_pc_windows_msvc=llvm-lib
export CFLAGS_x86_64_pc_windows_msvc="$inc" CXXFLAGS_x86_64_pc_windows_msvc="$inc"
export CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER=lld-link
export CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS="-Lnative=$crt_lib -Lnative=$sdk_lib/ucrt/x86_64 -Lnative=$sdk_lib/um/x86_64"

# zig's libc file for the same SDK. zig also reads it for the build's own Linux helpers, which
# need a non-empty cc_dir to pass its check.
cat > "$tools/zig-libc.txt" <<EOF
include_dir=$sdk_inc/ucrt
sys_include_dir=$crt_inc
crt_dir=$sdk_lib/ucrt/x86_64
msvc_lib_dir=$crt_lib
kernel32_lib_dir=$sdk_lib/um/x86_64
cc_dir=$(dirname "$(gcc -print-file-name=crtbegin.o)")
darwin_sdk_dir=
EOF

# Ghostty's terminal library, from the source and zig crates/terminal/build_support.rs pins.
support=crates/terminal/build_support.rs
ghostty_url=$(grep -A1 'GHOSTTY_TARBALL_URL' "$support" | grep -o 'https://[^"]*')
ghostty_sha=$(grep -A1 'GHOSTTY_TARBALL_SHA256' "$support" | grep -o '[0-9a-f]\{64\}')
zig_url=$(grep -o 'https://ziglang.org/download/[^"]*zig-x86_64-linux-[^"]*' "$support")
curl -fsSL --retry 3 "$zig_url" | tar -xJ -C "$tools"
zig=$(ls -d "$tools"/zig-x86_64-linux-*/zig)
mkdir "$tools/ghostty"
curl -fsSL --retry 3 -o "$tools/ghostty.tar.gz" "$ghostty_url"
echo "$ghostty_sha  $tools/ghostty.tar.gz" | sha256sum -c -
tar -xzf "$tools/ghostty.tar.gz" -C "$tools/ghostty" --strip-components=1
(
  cd "$tools/ghostty"
  export ZIG_LIBC=$tools/zig-libc.txt ZIG_GLOBAL_CACHE_DIR=$tools/zig-cache
  zig_build=("$zig" build -Demit-lib-vt=true -Dtarget=x86_64-windows-msvc -Doptimize=ReleaseFast)
  "${zig_build[@]}" --fetch=all
  translate_c=$(ls -d zig-pkg/translate_c-*/src/main.zig)
  python3 - "$translate_c" <<'PY'
import sys
path = sys.argv[1]
src = open(path).read()
anchor = "    const libc_installation = if (libc_paths_file) |libc_file|"
assert src.count(anchor) == 1, "translate-c changed: update windows-x64.sh's patch"
src = src.replace(anchor, '    if (libc_paths_file == null) libc_paths_file = environ_map.get("ZIG_LIBC");\n' + anchor)
open(path, "w").write(src)
PY
  "${zig_build[@]}"
)
export GHOSTTY_VT_LIB=$tools/ghostty/zig-out/lib/ghostty-vt-static.lib

cargo build --locked --profile release-quick -p opencode-desktop --target "$triple"

stage=$tools/stage
mkdir "$stage"
cp "target/$triple/release-quick/opencode-desktop.exe" "$stage/daisy-bloom.exe"
bun install --cwd bridge --frozen-lockfile
bun run --cwd bridge compile -- --target bun-windows-x64 --outfile "$stage/daisy-bloom-bridge.exe"
bun run --cwd bridge ssh-bridges -- "$stage/ssh-bridges"
cp apps/desktop/assets/icon/art-512.png "$stage/notification-icon.png"
cp LICENSE THIRD_PARTY_NOTICES.md "$stage/"

stem=$out/Daisy-Bloom-$version-windows-x64
(cd "$stage" && tar --format=pax -cf - -- * | zstd -19 -T0 -q -o "$stem.tar.zst")
(cd "$stage" && zip -qr "$stem.zip" -- *)
OPENCODE_RUNE_SETUP_PAYLOAD=$stem.tar.zst cargo build --locked --profile release-quick -p opencode-rune-setup --target "$triple"
cp "target/$triple/release-quick/opencode-rune-setup.exe" "$stem-setup.exe"
ls -l "$out"
