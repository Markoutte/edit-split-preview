#!/usr/bin/env bash
# Remove a macOS installation created by install-macos.sh.
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This script is for macOS. On Linux run ./uninstall.sh instead." >&2
  exit 1
fi

prefix="${PREFIX:-$HOME}"
app="$prefix/Applications/ESP.app"
bindir="$prefix/bin"

if [[ -z "$app" || "$app" != *.app ]]; then
  echo "Refusing to remove an unexpected path: $app" >&2
  exit 1
fi

# Only remove the CLI link when it is the symlink this installer created.
for name in esp mdview; do
  if [[ -L "$bindir/$name" ]]; then
    target="$(readlink "$bindir/$name" || true)"
    if [[ "$target" == *"ESP.app/Contents/MacOS/"* ]]; then
      rm -f "$bindir/$name"
    fi
  fi
done

rm -rf "$app"

lsregister="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [[ -x "$lsregister" && ! -d "$app" ]]; then
  "$lsregister" -u "$app" >/dev/null 2>&1 || true
fi

echo "ESP removed from $prefix"
