#!/usr/bin/env bash
# Install Markdown Viewer for the current user (no root required).
set -euo pipefail

here="$(cd -- "$(dirname -- "$(readlink -f -- "$0")")" && pwd)"
prefix="${PREFIX:-$HOME/.local}"
bindir="$prefix/bin"
appsdir="$prefix/share/applications"
icondir="$prefix/share/icons/hicolor/scalable/apps"
datadir="$prefix/share/markdown-viewer"

if ! python3 - <<'PY' >/dev/null 2>&1
import gi
gi.require_version("Gtk", "3.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import Gtk, WebKit2
PY
then
  echo "Dependencies are missing." >&2
  echo "Install PyGObject, GTK 3 and WebKit2GTK 4.1 first." >&2
  echo "On Ubuntu: sudo apt install python3-gi gir1.2-gtk-3.0 gir1.2-webkit2-4.1" >&2
  exit 1
fi

mkdir -p "$bindir" "$appsdir" "$icondir"

# Install a self-contained copy so the checkout can be moved afterwards.
rm -rf "$datadir"
mkdir -p "$datadir"
cp -a "$here/mdtool" "$datadir/"
cp -a "$here/assets" "$datadir/"
find "$datadir" -type d -name __pycache__ -prune -exec rm -rf {} + 2>/dev/null || true
find "$datadir" -name "*.pyc" -delete 2>/dev/null || true

cat > "$bindir/mdview" <<WRAPPER
#!/usr/bin/env bash
set -euo pipefail
export PYTHONPATH="$datadir\${PYTHONPATH:+:\$PYTHONPATH}"
exec python3 -m mdtool "\$@"
WRAPPER
chmod +x "$bindir/mdview"

cp "$here/assets/icon.svg" "$icondir/io.mdtool.MarkdownViewer.svg"

cat > "$appsdir/mdview.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Markdown Viewer
GenericName=Markdown and CSV Editor
Comment=Read and edit Markdown and CSV with live previews
Exec="$bindir/mdview" %F
TryExec=$bindir/mdview
Icon=io.mdtool.MarkdownViewer
Terminal=false
Categories=Utility;TextEditor;
Keywords=markdown;md;csv;tsv;table;notes;editor;preview;mermaid;latex;
MimeType=text/markdown;text/x-markdown;text/csv;text/tab-separated-values;
StartupNotify=true
DESKTOP
chmod +x "$appsdir/mdview.desktop"

# Best-effort desktop caches.
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$appsdir" >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "$prefix/share/icons/hicolor" >/dev/null 2>&1 || true
fi

echo "Installed Markdown Viewer"
echo "  launcher: $bindir/mdview"
echo "  desktop:  $appsdir/mdview.desktop"
echo
echo "Make sure $bindir is on your PATH, then run: mdview [file.md]"
echo "To open Markdown files by default:"
echo "  xdg-mime default mdview.desktop text/markdown"
