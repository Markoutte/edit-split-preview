#!/usr/bin/env bash
# Build and install ESP as a macOS application bundle.
#
# The bundle goes to $PREFIX/Applications/ESP.app (default
# ~/Applications) and an `esp` launcher is linked into $PREFIX/bin, so no
# root access is required. Use PREFIX=/Applications to install system-wide.
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This installer is for macOS. On Linux run ./install.sh instead." >&2
  exit 1
fi

here="$(cd -- "$(dirname -- "$0")" && pwd -P)"
prefix="${PREFIX:-$HOME}"
app="$prefix/Applications/ESP.app"
bindir="$prefix/bin"

if ! command -v cargo >/dev/null 2>&1; then
  echo "cargo was not found. Install Rust from https://rustup.rs first." >&2
  exit 1
fi

if ! xcode-select -p >/dev/null 2>&1; then
  echo "Xcode Command Line Tools were not found." >&2
  echo "Install them with: xcode-select --install" >&2
  exit 1
fi

version="$(sed -n 's/^version = "\(.*\)"$/\1/p' "$here/Cargo.toml" | head -n 1)"
if [[ -z "$version" ]]; then
  version="0.0.0"
fi

echo "Building ESP…"
(cd "$here" && cargo build --release)

echo "Creating $app"
# Guard against an empty or accidental path before replacing the bundle.
if [[ -z "$app" || "$app" != *.app ]]; then
  echo "Refusing to install to an unexpected path: $app" >&2
  exit 1
fi
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"

install -m 755 "$here/target/release/esp" "$app/Contents/MacOS/esp"
cp -a "$here/assets" "$app/Contents/Resources/assets"
if [[ -f "$here/assets/icon.icns" ]]; then
  cp "$here/assets/icon.icns" "$app/Contents/Resources/AppIcon.icns"
fi
printf 'APPL????' > "$app/Contents/PkgInfo"

cat > "$app/Contents/Info.plist" <<PLIST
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

sign_identity="${CODESIGN_IDENTITY:--}"
host_arch="$(uname -m)"
case "$host_arch" in
  arm64|x86_64) ;;
  *) echo "Unsupported macOS architecture: $host_arch" >&2; exit 1 ;;
esac
"$here/dist/macos-quicklook.sh" "$app" "$version" "$sign_identity" "$host_arch"

mkdir -p "$bindir"
ln -sfn "$app/Contents/MacOS/esp" "$bindir/esp"
# Remove the legacy launcher name from older installs.
if [[ -L "$bindir/mdview" ]]; then
  legacy="$(readlink "$bindir/mdview" || true)"
  if [[ "$legacy" == *"ESP.app/Contents/MacOS/"* ]]; then
    rm -f "$bindir/mdview"
  fi
fi

# Sign the host after the embedded extension; the extension is signed with its
# own sandbox entitlements by dist/macos-quicklook.sh.
if command -v codesign >/dev/null 2>&1; then
  if [[ "$sign_identity" == "-" ]]; then
    codesign --force --sign - "$app" >/dev/null 2>&1 || true
  else
    codesign --force --options runtime --timestamp \
      --sign "$sign_identity" "$app" >/dev/null 2>&1 || true
  fi
fi

# Register the bundle so Finder and "Open With" know about the document types.
lsregister="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [[ -x "$lsregister" ]]; then
  "$lsregister" -f "$app" >/dev/null 2>&1 || true
fi

echo "Installed ESP"
echo "  app:      $app"
echo "  launcher: $bindir/esp"
echo
echo "Open it with: open -a \"$app\""
echo "or from the command line: $bindir/esp ~/notes.md"
