#!/usr/bin/env bash
# Build ESP.app and package it as a compressed .dmg.
#
# Run on macOS with Xcode Command Line Tools and Rust installed. The bundle is
# staged in dist/.work/macos/; the disk image is written to dist/ (or --out).
#
# Signing:
#   CODESIGN_IDENTITY   "Developer ID Application: ..." for distribution.
#                       Defaults to "-" (ad-hoc), which is enough to launch a
#                       locally built app but not for distribution.
#   NOTARY_PROFILE      Optional notarytool keychain profile. When set, the dmg
#                       is submitted and stapled. Requires CODESIGN_IDENTITY.
#
# Usage:
#   ./dist/build.sh [--out DIR] [--no-build] [--universal]
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
root="$(cd -- "$here/.." && pwd -P)"

say() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

out="$here"
no_build=0
universal="${MACOS_UNIVERSAL:-0}"

while (($#)); do
  case "$1" in
    --out)
      [[ $# -ge 2 ]] || die "--out needs a directory"
      out="$2"
      shift
      ;;
    --no-build) no_build=1 ;;
    --universal) universal=1 ;;
    -h|--help)
      awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done

[[ "$(uname -s)" == "Darwin" ]] || die "the macOS .dmg must be built on macOS"
command -v cargo >/dev/null 2>&1 || die "cargo was not found. Install Rust from https://rustup.rs first."
command -v hdiutil >/dev/null 2>&1 || die "hdiutil was not found (part of macOS)"
xcode-select -p >/dev/null 2>&1 || die "Xcode Command Line Tools were not found. Run: xcode-select --install"

# Version precedence: ESP_VERSION, then the VERSION file, then Cargo.toml.
version="${ESP_VERSION:-}"
if [[ -z "$version" && -f "$root/VERSION" ]]; then
  version="$(tr -d '[:space:]' < "$root/VERSION")"
fi
if [[ -z "$version" ]]; then
  version="$(sed -n 's/^version = "\(.*\)"$/\1/p' "$root/Cargo.toml" | head -n 1)"
fi
version="${version#v}"
[[ -n "$version" ]] || die "could not determine the version (ESP_VERSION, VERSION or Cargo.toml)"

mkdir -p "$out"
out="$(cd -- "$out" && pwd -P)"

host_arch="$(uname -m)"
if ((universal)); then
  targets=(aarch64-apple-darwin x86_64-apple-darwin)
  arch_label="universal"
else
  case "$host_arch" in
    arm64) targets=(aarch64-apple-darwin); arch_label="arm64" ;;
    x86_64) targets=(x86_64-apple-darwin); arch_label="x86_64" ;;
    *) die "unsupported macOS architecture: $host_arch" ;;
  esac
fi

work="$out/.work/macos"
bundle="$work/ESP.app"
dmg="$out/ESP-$version-macos-$arch_label.dmg"

say "ESP $version ($arch_label)"

# Keep the bundle compatible with macOS 11 Big Sur, as documented in README.
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-11.0}"

binaries=()
for triple in "${targets[@]}"; do
  built="$root/target/$triple/release/esp"
  if ((no_build)); then
    # A plain `cargo build --release` writes target/release/esp, while this
    # script writes target/<triple>/release/esp. Reuse whichever is newest so
    # --no-build never packages an older binary.
    host_bin="$root/target/release/esp"
    if ((!universal)) && [[ -x "$host_bin" && ( ! -e "$built" || "$host_bin" -nt "$built" ) ]]; then
      built="$host_bin"
    fi
    [[ -x "$built" ]] || die "--no-build was given but no release binary exists (run cargo build --release first)"
  else
    if ! rustup target list --installed 2>/dev/null | grep -qx "$triple"; then
      command -v rustup >/dev/null 2>&1 || die "the Rust target $triple is not installed"
      say "installing Rust target $triple"
      rustup target add "$triple"
    fi
    say "cargo build --release --target $triple"
    cargo build --release --manifest-path "$root/Cargo.toml" --target "$triple"
  fi
  [[ -x "$built" ]] || die "the build did not produce $built"
  binaries+=("$built")
done

rm -rf "$work"
mkdir -p "$bundle/Contents/MacOS" "$bundle/Contents/Resources" "$work/bin"

if ((${#binaries[@]} > 1)); then
  command -v lipo >/dev/null 2>&1 || die "lipo was not found"
  say "creating a universal binary with lipo"
  lipo -create -output "$work/bin/esp" "${binaries[@]}"
else
  cp "${binaries[0]}" "$work/bin/esp"
fi
install -m 755 "$work/bin/esp" "$bundle/Contents/MacOS/esp"

say "staging ESP.app"
cp -a "$root/assets" "$bundle/Contents/Resources/assets"
if [[ -f "$root/assets/icon.icns" ]]; then
  cp "$root/assets/icon.icns" "$bundle/Contents/Resources/AppIcon.icns"
fi
printf 'APPL????' > "$bundle/Contents/PkgInfo"

cat > "$bundle/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleName</key>
    <string>ESP</string>
    <key>CFBundleDisplayName</key>
    <string>ESP</string>
    <key>CFBundleIdentifier</key>
    <string>io.mdtool.MarkdownViewer</string>
    <key>CFBundleVersion</key>
    <string>$version</string>
    <key>CFBundleShortVersionString</key>
    <string>$version</string>
    <key>CFBundleExecutable</key>
    <string>esp</string>
    <key>CFBundleIconFile</key>
    <string>AppIcon</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleDevelopmentRegion</key>
    <string>en</string>
    <key>LSMinimumSystemVersion</key>
    <string>11.0</string>
    <key>LSApplicationCategoryType</key>
    <string>public.app-category.productivity</string>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>NSMicrophoneUsageDescription</key>
    <string>ESP records voice notes attached to document footnotes.</string>
    <key>NSPrincipalClass</key>
    <string>NSApplication</string>
    <key>NSHumanReadableCopyright</key>
    <string>MIT licensed</string>
    <key>NSAppTransportSecurity</key>
    <dict>
        <key>NSAllowsArbitraryLoads</key>
        <true/>
        <key>NSAllowsArbitraryLoadsInWebContent</key>
        <true/>
    </dict>
    <key>CFBundleDocumentTypes</key>
    <array>
        <dict>
            <key>CFBundleTypeName</key>
            <string>Markdown Document</string>
            <key>CFBundleTypeRole</key>
            <string>Editor</string>
            <key>LSHandlerRank</key>
            <string>Alternate</string>
            <key>LSItemContentTypes</key>
            <array>
                <string>net.daringfireball.markdown</string>
            </array>
            <key>CFBundleTypeExtensions</key>
            <array>
                <string>md</string>
                <string>markdown</string>
                <string>mdown</string>
                <string>mkd</string>
                <string>mdx</string>
            </array>
        </dict>
        <dict>
            <key>CFBundleTypeName</key>
            <string>CSV Document</string>
            <key>CFBundleTypeRole</key>
            <string>Editor</string>
            <key>LSHandlerRank</key>
            <string>Alternate</string>
            <key>LSItemContentTypes</key>
            <array>
                <string>public.comma-separated-values-text</string>
            </array>
            <key>CFBundleTypeExtensions</key>
            <array>
                <string>csv</string>
            </array>
        </dict>
        <dict>
            <key>CFBundleTypeName</key>
            <string>TSV Document</string>
            <key>CFBundleTypeRole</key>
            <string>Editor</string>
            <key>LSHandlerRank</key>
            <string>Alternate</string>
            <key>LSItemContentTypes</key>
            <array>
                <string>public.tab-separated-values-text</string>
            </array>
            <key>CFBundleTypeExtensions</key>
            <array>
                <string>tsv</string>
                <string>tab</string>
            </array>
        </dict>
        <dict>
            <key>CFBundleTypeName</key>
            <string>Plain Text Document</string>
            <key>CFBundleTypeRole</key>
            <string>Editor</string>
            <key>LSHandlerRank</key>
            <string>Alternate</string>
            <key>LSItemContentTypes</key>
            <array>
                <string>public.plain-text</string>
            </array>
            <key>CFBundleTypeExtensions</key>
            <array>
                <string>txt</string>
                <string>todo</string>
                <string>todotxt</string>
                <string>dot</string>
                <string>gv</string>
            </array>
        </dict>
        <dict>
            <key>CFBundleTypeName</key>
            <string>EPUB Book</string>
            <key>CFBundleTypeRole</key>
            <string>Viewer</string>
            <key>LSHandlerRank</key>
            <string>Alternate</string>
            <key>LSItemContentTypes</key>
            <array>
                <string>org.idpf.epub-container</string>
            </array>
            <key>CFBundleTypeExtensions</key>
            <array>
                <string>epub</string>
            </array>
        </dict>
        <dict>
            <key>CFBundleTypeName</key>
            <string>CBZ Comic Archive</string>
            <key>CFBundleTypeRole</key>
            <string>Viewer</string>
            <key>LSHandlerRank</key>
            <string>Alternate</string>
            <key>LSItemContentTypes</key>
            <array>
                <string>io.mdtool.esp.cbz</string>
            </array>
            <key>CFBundleTypeExtensions</key>
            <array>
                <string>cbz</string>
            </array>
        </dict>
        <dict>
            <key>CFBundleTypeName</key>
            <string>Graphviz DOT</string>
            <key>CFBundleTypeRole</key>
            <string>Viewer</string>
            <key>LSHandlerRank</key>
            <string>Alternate</string>
            <key>LSItemContentTypes</key>
            <array>
                <string>io.mdtool.esp.graphviz</string>
            </array>
            <key>CFBundleTypeExtensions</key>
            <array>
                <string>gv</string>
            </array>
        </dict>
        <dict>
            <key>CFBundleTypeName</key>
            <string>TypeScript Source</string>
            <key>CFBundleTypeRole</key>
            <string>Editor</string>
            <key>LSHandlerRank</key>
            <string>Alternate</string>
            <key>LSItemContentTypes</key>
            <array>
                <string>io.mdtool.esp.typescript</string>
            </array>
            <key>CFBundleTypeExtensions</key>
            <array>
                <string>ts</string>
                <string>mts</string>
                <string>cts</string>
                <string>tsx</string>
            </array>
        </dict>
        <dict>
            <key>CFBundleTypeName</key>
            <string>Source Code</string>
            <key>CFBundleTypeRole</key>
            <string>Editor</string>
            <key>LSHandlerRank</key>
            <string>Alternate</string>
            <key>LSItemContentTypes</key>
            <array>
                <string>io.mdtool.esp.source</string>
            </array>
        </dict>
    </array>
    <key>UTImportedTypeDeclarations</key>
    <array>
        <dict>
            <key>UTTypeIdentifier</key>
            <string>net.daringfireball.markdown</string>
            <key>UTTypeDescription</key>
            <string>Markdown Document</string>
            <key>UTTypeConformsTo</key>
            <array>
                <string>public.plain-text</string>
            </array>
            <key>UTTypeTagSpecification</key>
            <dict>
                <key>public.filename-extension</key>
                <array>
                    <string>md</string>
                    <string>markdown</string>
                    <string>mdown</string>
                    <string>mkd</string>
                    <string>mdx</string>
                </array>
            </dict>
        </dict>
    </array>
    <key>UTExportedTypeDeclarations</key>
    <array>
        <dict>
            <key>UTTypeIdentifier</key>
            <string>io.mdtool.esp.cbz</string>
            <key>UTTypeDescription</key>
            <string>CBZ Comic Archive</string>
            <key>UTTypeConformsTo</key>
            <array>
                <string>public.data</string>
                <string>public.zip-archive</string>
            </array>
            <key>UTTypeTagSpecification</key>
            <dict>
                <key>public.filename-extension</key>
                <array>
                    <string>cbz</string>
                </array>
            </dict>
        </dict>
        <dict>
            <key>UTTypeIdentifier</key>
            <string>io.mdtool.esp.graphviz</string>
            <key>UTTypeDescription</key>
            <string>Graphviz DOT</string>
            <key>UTTypeConformsTo</key>
            <array>
                <string>public.plain-text</string>
            </array>
            <key>UTTypeTagSpecification</key>
            <dict>
                <key>public.filename-extension</key>
                <array>
                    <string>gv</string>
                </array>
            </dict>
        </dict>
        <dict>
            <key>UTTypeIdentifier</key>
            <string>io.mdtool.esp.typescript</string>
            <key>UTTypeDescription</key>
            <string>TypeScript Source</string>
            <key>UTTypeConformsTo</key>
            <array>
                <string>public.source-code</string>
            </array>
            <key>UTTypeTagSpecification</key>
            <dict>
                <key>public.filename-extension</key>
                <array>
                    <string>ts</string>
                    <string>mts</string>
                    <string>cts</string>
                    <string>tsx</string>
                </array>
            </dict>
        </dict>
        <dict>
            <key>UTTypeIdentifier</key>
            <string>io.mdtool.esp.source</string>
            <key>UTTypeDescription</key>
            <string>Source Code</string>
            <key>UTTypeConformsTo</key>
            <array>
                <string>public.source-code</string>
            </array>
            <key>UTTypeTagSpecification</key>
            <dict>
                <key>public.filename-extension</key>
                <array>
                    <string>cjs</string>
                    <string>clj</string>
                    <string>cljc</string>
                    <string>cljs</string>
                    <string>cmake</string>
                    <string>cython</string>
                    <string>dart</string>
                    <string>dockerfile</string>
                    <string>dpk</string>
                    <string>dpr</string>
                    <string>escript</string>
                    <string>ex</string>
                    <string>f03</string>
                    <string>f08</string>
                    <string>fish</string>
                    <string>fsi</string>
                    <string>fsx</string>
                    <string>gemspec</string>
                    <string>gql</string>
                    <string>gradle</string>
                    <string>graphql</string>
                    <string>groovy</string>
                    <string>gvy</string>
                    <string>gy</string>
                    <string>hs</string>
                    <string>jsx</string>
                    <string>jl</string>
                    <string>lhs</string>
                    <string>lpr</string>
                    <string>nim</string>
                    <string>nimble</string>
                    <string>nix</string>
                    <string>ps1</string>
                    <string>psd1</string>
                    <string>psm1</string>
                    <string>pyi</string>
                    <string>pyw</string>
                    <string>pyx</string>
                    <string>rake</string>
                    <string>rmd</string>
                    <string>sc</string>
                    <string>scala</string>
                    <string>vbhtml</string>
                    <string>wast</string>
                    <string>wat</string>
                </array>
            </dict>
        </dict>
    </array>
</dict>
</plist>
PLIST

plutil -lint "$bundle/Contents/Info.plist" >/dev/null

sign_identity="${CODESIGN_IDENTITY:--}"
quicklook_arches=()
for triple in "${targets[@]}"; do
  case "$triple" in
    aarch64-apple-darwin) quicklook_arches+=(arm64) ;;
    x86_64-apple-darwin) quicklook_arches+=(x86_64) ;;
  esac
done
"$root/dist/macos-quicklook.sh" "$bundle" "$version" "$sign_identity" "${quicklook_arches[@]}"

say "signing ESP.app"
if [[ "$sign_identity" == "-" ]]; then
  codesign --force --sign - "$bundle" >/dev/null
else
  codesign --force --options runtime --timestamp \
    --sign "$sign_identity" "$bundle"
fi
codesign --verify --deep --strict "$bundle"

say "creating the disk image"
rm -f "$dmg"
stage="$work/dmg"
rm -rf "$stage"
mkdir -p "$stage"
ditto "$bundle" "$stage/ESP.app"
ln -s /Applications "$stage/Applications"
hdiutil create -quiet -volname "ESP $version" -srcfolder "$stage" \
  -fs HFS+ -format UDZO -ov "$dmg"

if [[ -n "${NOTARY_PROFILE:-}" ]]; then
  [[ "$sign_identity" != "-" ]] || die "NOTARY_PROFILE requires CODESIGN_IDENTITY"
  command -v xcrun >/dev/null 2>&1 || die "xcrun was not found"
  say "notarizing the disk image"
  xcrun notarytool submit "$dmg" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$dmg"
fi

say "built $dmg ($(du -h "$dmg" | cut -f1))"
