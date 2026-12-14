#!/usr/bin/env bash
# Build ESP and package it as a Debian .deb for Ubuntu and Debian.
#
# Run on Linux with Rust, dpkg tools and the GTK 3 / WebKit2GTK 4.1
# development headers installed. The package tree is staged in
# dist/.work/debian/; the .deb is written to dist/ (or --out).
#
# Runtime dependencies are computed with dpkg-shlibdeps when dpkg-dev is
# installed, so build the package on the Ubuntu/Debian release you intend to
# support. Without dpkg-dev a sensible manual dependency list is used.
#
# Usage:
#   ./dist/build-deb.sh [--out DIR] [--no-build]
#
# Environment:
#   DEB_MAINTAINER   Maintainer field, defaults to the git user or
#                    "ESP contributors <esp@localhost>".
#   DEB_HOMEPAGE     Homepage field.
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

command -v dpkg >/dev/null 2>&1 || die "dpkg was not found (this script targets Ubuntu/Debian)"
command -v dpkg-deb >/dev/null 2>&1 || die "dpkg-deb was not found (install the dpkg package)"

if ((!no_build)); then
  command -v cargo >/dev/null 2>&1 || die "cargo was not found. Install Rust from https://rustup.rs first."
  command -v pkg-config >/dev/null 2>&1 || die "pkg-config was not found. On Ubuntu: sudo apt install build-essential pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev"
  pkg-config --exists gtk+-3.0 webkit2gtk-4.1 \
    || die "GTK 3 and WebKit2GTK 4.1 development headers are missing. On Ubuntu: sudo apt install build-essential pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev"
fi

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

arch="$(dpkg --print-architecture)"
[[ -n "$arch" ]] || die "could not determine the Debian architecture"

maintainer="${DEB_MAINTAINER:-}"
if [[ -z "$maintainer" ]]; then
  git_name="$(git -C "$root" config user.name 2>/dev/null || true)"
  git_email="$(git -C "$root" config user.email 2>/dev/null || true)"
  if [[ -n "$git_name" && -n "$git_email" ]]; then
    maintainer="$git_name <$git_email>"
  else
    maintainer="ESP contributors <esp@localhost>"
  fi
fi
homepage="${DEB_HOMEPAGE:-https://github.com/Markoutte/edit-split-preview}"

mkdir -p "$out"
out="$(cd -- "$out" && pwd -P)"

work="$out/.work/debian"
pkgname="esp"
pkgroot="$work/${pkgname}_${version}_${arch}"
deb="$out/${pkgname}_${version}_${arch}.deb"

say "ESP $version ($arch)"

if ((no_build)); then
  binary="$root/target/release/esp"
  [[ -x "$binary" ]] || die "--no-build was given but no release binary exists (run cargo build --release first)"
else
  say "cargo build --release"
  cargo build --release --manifest-path "$root/Cargo.toml"
  binary="$root/target/release/esp"
fi
[[ -x "$binary" ]] || die "the build did not produce $binary"
[[ -f "$root/assets/index.html" ]] || die "the web assets are missing from $root/assets"

say "staging the package tree"
rm -rf "$work"
mkdir -p "$pkgroot/usr/bin"

install -m 755 "$binary" "$pkgroot/usr/bin/esp"

# assets_dir() looks in <bindir>/../share/markdown-viewer/assets.
mkdir -p "$pkgroot/usr/share/markdown-viewer"
cp -a "$root/assets" "$pkgroot/usr/share/markdown-viewer/assets"

install -Dm644 "$root/assets/icon.svg" \
  "$pkgroot/usr/share/icons/hicolor/scalable/apps/io.mdtool.MarkdownViewer.svg"
install -Dm644 "$root/assets/icon-1024.png" \
  "$pkgroot/usr/share/icons/hicolor/1024x1024/apps/io.mdtool.MarkdownViewer.png"
install -Dm644 "$root/assets/icon-1024.png" \
  "$pkgroot/usr/share/pixmaps/io.mdtool.MarkdownViewer.png"

# Use an absolute icon path in the packaged launcher. It bypasses icon-theme
# name caches in a running desktop session and works even when the icon was
# installed after the session started.
install -d "$pkgroot/usr/share/applications"
sed 's|^Icon=.*|Icon=/usr/share/pixmaps/io.mdtool.MarkdownViewer.png|' \
  "$root/esp.desktop" > "$pkgroot/usr/share/applications/esp.desktop"

# AppStream metadata gives software centres the application name and icon
# instead of a generic .deb entry.
metainfo="$pkgroot/usr/share/metainfo/io.mdtool.MarkdownViewer.metainfo.xml"
mkdir -p "$(dirname "$metainfo")"
{
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<component type="desktop-application">
  <id>io.mdtool.MarkdownViewer</id>
  <metadata_license>CC0-1.0</metadata_license>
  <project_license>MIT</project_license>
  <name>ESP</name>
  <summary>Native Markdown, CSV, todo.txt and Graphviz editor</summary>
  <developer id="io.mdtool">
    <name>ESP contributors</name>
  </developer>
  <launchable type="desktop-id">esp.desktop</launchable>
  <icon type="stock">io.mdtool.MarkdownViewer</icon>
  <categories>
    <category>Utility</category>
    <category>TextEditor</category>
  </categories>
EOF
  if [[ -n "$homepage" ]]; then
    printf '  <url type="homepage">%s</url>\n' "$homepage"
  fi
  cat <<EOF
  <description>
    <p>ESP is a fast native Markdown, CSV, todo.txt and Graphviz reader and editor for Linux, built with GTK 3 and WebKit2GTK.</p>
    <p>It renders Mermaid, Graphviz, KaTeX and syntax-highlighted code offline with live previews for Markdown, CSV/TSV, todo.txt and DOT files.</p>
  </description>
  <content_rating type="oars-1.1"/>
  <releases>
    <release version="$version" date="$(date +%F)"/>
  </releases>
  <provides>
    <binary>esp</binary>
  </provides>
</component>
EOF
} > "$metainfo"

docdir="$pkgroot/usr/share/doc/$pkgname"
mkdir -p "$docdir"

# Machine-readable copyright (DEP-5), with the LICENSE text as the body.
{
  cat <<EOF
Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
Upstream-Name: ESP
EOF
  if [[ -n "$homepage" ]]; then
    printf 'Source: %s\n' "$homepage"
  fi
  cat <<EOF

Files: *
Copyright: 2026 ESP contributors
License: MIT
EOF
  awk '{ if ($0 == "") print " ."; else print " " $0 }' "$root/LICENSE"
} > "$docdir/copyright"

{
  printf '%s (%s) unstable; urgency=medium\n\n' "$pkgname" "$version"
  printf '  * Local package built by dist/build-deb.sh.\n\n'
  printf ' -- %s  %s\n' "$maintainer" "$(LC_ALL=C date -R)"
} | gzip -9n > "$docdir/changelog.Debian.gz"

installed_size="$(du -sk "$pkgroot" | cut -f1)"

# Direct shared-library dependencies, with alternatives for the GTK 3 and
# GLib time_t transition on Ubuntu 24.04+. dpkg-shlibdeps refines this below.
depends="libc6, libgcc-s1, libgdk-pixbuf-2.0-0, libglib2.0-0t64 | libglib2.0-0, libgtk-3-0t64 | libgtk-3-0, libjavascriptcoregtk-4.1-0, libwebkit2gtk-4.1-0"
if command -v dpkg-shlibdeps >/dev/null 2>&1; then
  mkdir -p "$work/debian"
  cat > "$work/debian/control" <<EOF
Source: $pkgname
Section: editors
Priority: optional
Maintainer: $maintainer

Package: $pkgname
Architecture: any
Description: ESP
 ESP.
EOF
  if shlibs="$(cd "$work" && dpkg-shlibdeps -O "${pkgroot#"$work"/}/usr/bin/esp" 2>/dev/null \
      | sed -n 's/^shlibs:Depends=//p')" && [[ -n "$shlibs" ]]; then
    depends="$shlibs"
  fi
fi

mkdir -p "$pkgroot/DEBIAN"
{
  cat <<EOF
Package: $pkgname
Version: $version
Architecture: $arch
Maintainer: $maintainer
Installed-Size: $installed_size
Depends: $depends
Recommends: jq
Section: editors
Priority: optional
EOF
  if [[ -n "$homepage" ]]; then
    printf 'Homepage: %s\n' "$homepage"
  fi
  cat <<EOF
Description: native Markdown, CSV, todo.txt and Graphviz editor
 ESP is a fast native Markdown and CSV reader and editor for Linux. It
 renders Mermaid, Graphviz, KaTeX and syntax-highlighted code offline in a
 GTK 3 + WebKit2GTK window, with live previews for Markdown, CSV/TSV,
 todo.txt and DOT files.
EOF
} > "$pkgroot/DEBIAN/control"

cat > "$pkgroot/DEBIAN/postinst" <<'POSTINST'
#!/bin/sh
set -e
if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database -q /usr/share/applications || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi
exit 0
POSTINST

cat > "$pkgroot/DEBIAN/postrm" <<'POSTRM'
#!/bin/sh
set -e
if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database -q /usr/share/applications || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi
exit 0
POSTRM

(
  cd "$pkgroot"
  find . -type f ! -path './DEBIAN/*' -print0 \
    | LC_ALL=C sort -z \
    | xargs -0 -r md5sum \
    | sed 's|  \./|  |'
) > "$pkgroot/DEBIAN/md5sums"

chmod 644 "$pkgroot/DEBIAN/control" "$pkgroot/DEBIAN/md5sums"
chmod 755 "$pkgroot/DEBIAN/postinst" "$pkgroot/DEBIAN/postrm"

# Normalise permissions: do not preserve a developer's group-writable mode
# from the checkout in the installed package.
find "$pkgroot" -type d -exec chmod 755 {} +
find "$pkgroot" -type f -exec chmod 644 {} +
chmod 755 "$pkgroot/usr/bin/esp" \
  "$pkgroot/DEBIAN/postinst" "$pkgroot/DEBIAN/postrm"

say "creating the .deb"
rm -f "$deb"
if dpkg-deb --help 2>/dev/null | grep -q -- '--root-owner-group'; then
  dpkg-deb --root-owner-group -Zxz --build "$pkgroot" "$deb" >/dev/null
else
  command -v fakeroot >/dev/null 2>&1 \
    || die "this dpkg-deb lacks --root-owner-group and fakeroot is not installed"
  fakeroot dpkg-deb -Zxz --build "$pkgroot" "$deb" >/dev/null
fi

dpkg-deb --info "$deb" >/dev/null

say "built $deb ($(du -h "$deb" | cut -f1))"
printf '\nInstall with:\n  sudo apt install %s\n' "$deb"
