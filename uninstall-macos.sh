#!/usr/bin/env bash
# Remove a macOS installation created by install-macos.sh.
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This script is for macOS. On Linux run ./uninstall.sh instead." >&2
  exit 1
fi

prefix="${PREFIX:-$HOME}"
app="$prefix/Applications/Markdown Viewer.app"
bindir="$prefix/bin"

if [[ -z "$app" || "$app" != *.app ]]; then
  echo "Refusing to remove an unexpected path: $app" >&2
  exit 1
fi

# Only remove the CLI link when it is the symlink this installer created.
if [[ -L "$bindir/mdview" ]]; then
  target="$(readlink "$bindir/mdview" || true)"
  if [[ "$target" == *"Markdown Viewer.app/Contents/MacOS/mdview" ]]; then
    rm -f "$bindir/mdview"
  fi
fi

rm -rf "$app"

lsregister="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [[ -x "$lsregister" && ! -d "$app" ]]; then
  "$lsregister" -u "$app" >/dev/null 2>&1 || true
fi

echo "Markdown Viewer removed from $prefix"
