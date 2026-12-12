#!/usr/bin/env bash
# Install ESP for the current user (no root required).
set -euo pipefail

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "This installer is for Linux (GTK 3 + WebKit2GTK)." >&2
  echo "On macOS run ./install-macos.sh instead." >&2
  exit 1
fi

here="$(cd -- "$(dirname -- "$(readlink -f -- "$0")")" && pwd)"
prefix="${PREFIX:-$HOME/.local}"
bindir="$prefix/bin"
appsdir="$prefix/share/applications"
icondir="$prefix/share/icons/hicolor/scalable/apps"
datadir="$prefix/share/markdown-viewer"

if ! command -v cargo >/dev/null 2>&1; then
  echo "cargo was not found. Install Rust from https://rustup.rs first." >&2
  exit 1
fi

if ! command -v pkg-config >/dev/null 2>&1; then
  echo "pkg-config was not found." >&2
  echo "On Ubuntu: sudo apt install build-essential pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev" >&2
  exit 1
fi

if ! pkg-config --exists gtk+-3.0 webkit2gtk-4.1; then
  echo "Development headers for GTK 3 and WebKit2GTK 4.1 are missing." >&2
  echo "On Ubuntu: sudo apt install build-essential pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev" >&2
  exit 1
fi

echo "Building ESP…"
(cd "$here" && cargo build --release)

mkdir -p "$bindir" "$appsdir" "$icondir" "$datadir"
install -m 755 "$here/target/release/esp" "$bindir/esp"
# Remove the old command and desktop entry installed under the previous name.
rm -f "$bindir/mdview" "$appsdir/mdview.desktop" "$appsdir/esp.desktop"

# Install the web assets next to the binary's data directory. Replace the
# data directory so files from older (Python) installations do not linger.
rm -rf "$datadir"
mkdir -p "$datadir"
cp -a "$here/assets" "$datadir/assets"

cp "$here/assets/icon.svg" "$icondir/io.mdtool.MarkdownViewer.svg"

cat > "$appsdir/esp.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=ESP
GenericName=Markdown, CSV, Todo and DOT Editor
Comment=Read and edit Markdown, CSV, todo.txt and DOT with live previews
Exec="$bindir/esp" %F
TryExec=$bindir/esp
Icon=io.mdtool.MarkdownViewer
Terminal=false
StartupWMClass=Esp
Categories=Utility;TextEditor;
Keywords=markdown;md;csv;tsv;table;todo;todo.txt;dot;graphviz;graph;notes;editor;preview;mermaid;latex;
MimeType=text/markdown;text/x-markdown;text/csv;text/tab-separated-values;text/vnd.graphviz;
StartupNotify=true
DESKTOP
chmod +x "$appsdir/esp.desktop"

# Best-effort desktop caches.
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$appsdir" >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "$prefix/share/icons/hicolor" >/dev/null 2>&1 || true
fi

echo "Installed ESP"
echo "  launcher: $bindir/esp"
echo "  assets:   $datadir/assets"
echo "  desktop:  $appsdir/esp.desktop"
echo
echo "Make sure $bindir is on your PATH, then run: esp [file.md]"
echo "To open Markdown files by default:"
echo "  xdg-mime default esp.desktop text/markdown"
