#!/usr/bin/env bash
# Build and stage the sandboxed Quick Look preview extension.
#
# Usage:
#   ./dist/macos-quicklook.sh APP_BUNDLE VERSION SIGN_IDENTITY ARCH [ARCH...]
#
# The appex is built separately from the Rust host, signed with its own
# entitlements, and then embedded at ESP.app/Contents/PlugIns. The host app is
# signed by the caller afterwards without --deep so the appex keeps those
# entitlements.
set -euo pipefail

if [[ $# -lt 4 ]]; then
  echo "usage: $0 APP_BUNDLE VERSION SIGN_IDENTITY ARCH [ARCH...]" >&2
  exit 2
fi

app="$1"
version="$2"
identity="$3"
shift 3
arches=("$@")

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
root="$(cd -- "$here/.." && pwd -P)"
quicklook_dir="$root/src/macos/quicklook"
appex="$app/Contents/PlugIns/ESPQuickLook.appex"
work="$here/.work/quicklook"

[[ "$app" == *.app ]] || { echo "error: unexpected app path: $app" >&2; exit 1; }
[[ -d "$app/Contents" ]] || { echo "error: app bundle not found: $app" >&2; exit 1; }
command -v xcrun >/dev/null 2>&1 || { echo "error: xcrun was not found" >&2; exit 2; }
command -v codesign >/dev/null 2>&1 || { echo "error: codesign was not found" >&2; exit 2; }

sdk="$(xcrun --sdk macosx --show-sdk-path)"
mkdir -p "$work"
binaries=()
for arch in "${arches[@]}"; do
  case "$arch" in
    arm64|x86_64) ;;
    *) echo "error: unsupported Quick Look architecture: $arch" >&2; exit 2 ;;
  esac
  output="$work/ESPQuickLook-$arch"
  echo "==> Quick Look extension ($arch)"
  xcrun --sdk macosx clang \
    -arch "$arch" \
    -mmacosx-version-min=12.0 \
    -isysroot "$sdk" \
    -fobjc-arc \
    -O2 \
    -Wall \
    -Wextra \
    -Wno-unused-parameter \
    -framework Foundation \
    -framework AppKit \
    -framework AVFoundation \
    -framework AVKit \
    -framework WebKit \
    -framework QuickLookUI \
    -e _NSExtensionMain \
    -o "$output" \
    "$quicklook_dir/ESPQuickLook.m"
  binaries+=("$output")
done

rm -rf "$appex"
mkdir -p "$appex/Contents/MacOS" "$appex/Contents/Resources/vendor"
if [[ ${#binaries[@]} -eq 1 ]]; then
  cp "${binaries[0]}" "$appex/Contents/MacOS/ESPQuickLook"
else
  lipo -create -output "$appex/Contents/MacOS/ESPQuickLook" "${binaries[@]}"
fi
chmod 755 "$appex/Contents/MacOS/ESPQuickLook"

sed "s/@VERSION@/$version/g" "$quicklook_dir/Info.plist.in" \
  > "$appex/Contents/Info.plist"
rm -f "$appex/Contents/PkgInfo"
printf 'XPC!' > "$appex/Contents/PkgInfo"

cp "$quicklook_dir/quicklook.html" "$appex/Contents/Resources/"
cp "$quicklook_dir/quicklook.js" "$appex/Contents/Resources/"
cp "$quicklook_dir/quicklook.css" "$appex/Contents/Resources/"

for library in hljs katex jszip viz; do
  cp -a "$root/assets/vendor/$library" "$appex/Contents/Resources/vendor/"
done
for library in marked.min.js purify.min.js mermaid.min.js; do
  cp "$root/assets/vendor/$library" "$appex/Contents/Resources/vendor/"
done
# The host app already carries the notices, but keeping a copy with the
# extension makes the embedded product self-describing.
cp -a "$root/assets/vendor/licenses" "$appex/Contents/Resources/vendor/"

# Source files may come from a checkout with a restrictive umask. Ensure the
# embedded resources stay readable when the app is installed system-wide.
chmod -R u+rwX,go+rX "$appex"

sign_args=(--force)
if [[ "$identity" != "-" ]]; then
  sign_args+=(--options runtime --timestamp)
fi
echo "==> signing ESPQuickLook.appex"
codesign "${sign_args[@]}" \
  --entitlements "$quicklook_dir/ESPQuickLook.entitlements" \
  --sign "$identity" \
  "$appex"
codesign --verify --strict "$appex"
