#!/usr/bin/env bash
# Build ESP and package it as a Debian .deb.
#
# Run on Debian/Ubuntu with the GTK 3 and WebKit2GTK 4.1 development packages:
#   sudo apt install build-essential pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev
#
# The package installs:
#   /usr/bin/esp
#   /usr/share/markdown-viewer/assets/           (renderer assets)
#   /usr/share/applications/esp.desktop
#   /usr/share/icons/hicolor/scalable/apps/io.mdtool.MarkdownViewer.svg
#   /usr/share/doc/esp/copyright
#
# Usage:
#   ./dist/build-linux.sh [--out DIR] [--no-build]
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
root="$(cd -- "$here/.." && pwd -P)"

say() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

out="$here"
no_build=0

while (($#)); do
  case "$1" in
    --out)
      [[ $# -ge 2 ]] || die "--out needs a directory"
      out="$2"
      shift
      ;;
    --no-build) no_build=1 ;;
    -h|--help)
      awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done

[[ "$(uname -s)" == "Linux" ]] || die "the .deb must be built on Linux"
command -v cargo >/dev/null 2>&1 || die "cargo was not found. Install Rust from https://rustup.rs first."
command -v dpkg-deb >/dev/null 2>&1 || die "dpkg-deb was not found (install the dpkg package)"
command -v pkg-config >/dev/null 2>&1 || die "pkg-config was not found"
pkg-config --exists gtk+-3.0 webkit2gtk-4.1 || die \
  "GTK 3 / WebKit2GTK 4.1 headers are missing. On Ubuntu: sudo apt install build-essential pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev"

version="$(sed -n 's/^version = "\(.*\)"$/\1/p' "$root/Cargo.toml" | head -n 1)"
[[ -n "$version" ]] || die "could not read the version from Cargo.toml"

mkdir -p "$out"
out="$(cd -- "$out" && pwd -P)"

case "$(uname -m)" in
  x86_64|amd64) debarch="amd64" ;;
  aarch64|arm64) debarch="arm64" ;;
  armv7l|armhf) debarch="armhf" ;;
  *) die "unsupported architecture: $(uname -m)" ;;
esac

if [[ -n "${CARGO_TARGET_DIR:-}" ]]; then
  case "$CARGO_TARGET_DIR" in
    /*) target_dir="$CARGO_TARGET_DIR" ;;
    *) target_dir="$root/$CARGO_TARGET_DIR" ;;
  esac
else
  target_dir="$root/target"
fi
binary="$target_dir/release/esp"

if ((no_build)); then
  [[ -x "$binary" ]] || die "--no-build was given but $binary does not exist"
else
  say "cargo build --release"
  (cd "$root" && cargo build --release)
fi
[[ -x "$binary" ]] || die "the build did not produce $binary"

say "ESP $version ($debarch)"

work="$out/.work/linux-$debarch"
pkg="$work/esp_${version}_${debarch}"
deb="$out/esp_${version}_${debarch}.deb"

rm -rf "$work"
mkdir -p \
  "$pkg/DEBIAN" \
  "$pkg/usr/bin" \
  "$pkg/usr/share/applications" \
  "$pkg/usr/share/icons/hicolor/scalable/apps" \
  "$pkg/usr/share/markdown-viewer" \
  "$pkg/usr/share/doc/esp"

say "staging the package tree"
install -m 755 "$binary" "$pkg/usr/bin/esp"
cp -a "$root/assets" "$pkg/usr/share/markdown-viewer/assets"
install -m 644 "$root/assets/icon.svg" \
  "$pkg/usr/share/icons/hicolor/scalable/apps/io.mdtool.MarkdownViewer.svg"

cat > "$pkg/usr/share/applications/esp.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=ESP
GenericName=Markdown, CSV, Todo and DOT Editor
Comment=Read and edit Markdown, CSV, todo.txt and DOT with live previews
Exec=esp %F
TryExec=esp
Icon=io.mdtool.MarkdownViewer
Terminal=false
Categories=Utility;TextEditor;
Keywords=markdown;md;csv;tsv;table;todo;todo.txt;dot;graphviz;graph;notes;editor;preview;mermaid;latex;
MimeType=text/markdown;text/x-markdown;text/csv;text/tab-separated-values;text/vnd.graphviz;
StartupNotify=true
DESKTOP
chmod 644 "$pkg/usr/share/applications/esp.desktop"

{
  printf 'Copyright (c) 2026 ESP contributors\n\n'
  cat "$root/LICENSE"
} > "$pkg/usr/share/doc/esp/copyright"
chmod 644 "$pkg/usr/share/doc/esp/copyright"

installed_size="$(du -sk "$pkg/usr" | cut -f1)"
maintainer="${DEB_MAINTAINER:-ESP contributors <esp@mdtool.io>}"

cat > "$pkg/DEBIAN/control" <<CONTROL
Package: esp
Version: $version
Section: editors
Priority: optional
Architecture: $debarch
Maintainer: $maintainer
Installed-Size: $installed_size
Depends: libgtk-3-0t64 | libgtk-3-0, libwebkit2gtk-4.1-0
Recommends: libjavascriptcoregtk-4.1-0
Description: fast native Markdown, CSV, todo.txt and Graphviz reader and editor
 ESP is a native desktop reader and editor for Markdown, CSV/TSV, todo.txt
 and Graphviz DOT files, with live previews powered by bundled Mermaid,
 KaTeX and Graphviz. It supports editing, project folders and HTML export.
CONTROL
chmod 644 "$pkg/DEBIAN/control"

say "building the .deb"
rm -f "$deb"
if dpkg-deb --help 2>&1 | grep -- '--root-owner-group' >/dev/null; then
  dpkg-deb --root-owner-group --build "$pkg" "$deb" >/dev/null
else
  command -v fakeroot >/dev/null 2>&1 || die "fakeroot is required by this old dpkg"
  fakeroot dpkg-deb --build "$pkg" "$deb" >/dev/null
fi

say "built $deb ($(du -h "$deb" | cut -f1))"
