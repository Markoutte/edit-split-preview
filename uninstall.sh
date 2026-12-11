#!/usr/bin/env bash
# Remove a user installation created by install.sh.
set -euo pipefail

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "This script removes a Linux installation." >&2
  echo "On macOS run ./uninstall-macos.sh instead." >&2
  exit 1
fi

prefix="${PREFIX:-$HOME/.local}"
bindir="$prefix/bin"
appsdir="$prefix/share/applications"
icondir="$prefix/share/icons/hicolor/scalable/apps"
datadir="$prefix/share/markdown-viewer"

rm -f "$bindir/esp" \
      "$bindir/mdview" \
      "$appsdir/esp.desktop" \
      "$appsdir/mdview.desktop" \
      "$icondir/io.mdtool.MarkdownViewer.svg"
rm -rf "$datadir"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$appsdir" >/dev/null 2>&1 || true
fi

echo "ESP removed from $prefix"
