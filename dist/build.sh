#!/usr/bin/env bash
# Universal packaging entry point for ESP.
#
# Detects the host OS and builds the matching installer:
#   macOS   -> ESP-<version>-macos-<arch>.dmg   (ESP.app inside)
#   Linux   -> esp_<version>_<arch>.deb
#   Windows -> ESP-<version>-windows-x64-setup.exe  (Inno Setup)
#
# On macOS a Linux .deb can also be produced in Docker. Windows installers
# must be built on Windows because the app links against the MSVC toolchain
# and the installer is assembled by Inno Setup.
#
# Usage:
#   ./dist/build.sh                 # build for the current host
#   ./dist/build.sh macos           # build the .dmg (macOS host only)
#   ./dist/build.sh linux           # build the .deb (Linux host, or Docker on macOS)
#   ./dist/build.sh windows         # build the .exe installer (Windows host only)
#   ./dist/build.sh all             # everything this host can build
#
# Options:
#   --out DIR         write artifacts to DIR (default: this dist/ folder)
#   --no-build        reuse target/release binaries instead of running cargo
#   --universal       macOS: build a universal arm64 + x86_64 app
#   --docker          macOS: force the Linux build to run in Docker
#   -h, --help        show this help
#
# Artefacts are written into dist/ and ignored by git; the scripts themselves
# are tracked.
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
root="$(cd -- "$here/.." && pwd -P)"

say() { printf '==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
  awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"
}

target=""
out="$here"
no_build=0
universal=0
want_docker=0

while (($#)); do
  case "$1" in
    macos|mac|darwin|dmg) target="macos" ;;
    linux|deb) target="linux" ;;
    windows|win|exe) target="windows" ;;
    all) target="all" ;;
    --out)
      [[ $# -ge 2 ]] || die "--out needs a directory"
      out="$2"
      shift
      ;;
    --no-build) no_build=1 ;;
    --universal) universal=1 ;;
    --docker) want_docker=1 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
  shift
done

case "$(uname -s)" in
  Darwin) host="macos" ;;
  Linux) host="linux" ;;
  MINGW*|MSYS*|CYGWIN*) host="windows" ;;
  *) die "unsupported host: $(uname -s)" ;;
esac

# `--docker` on its own means "build the Linux package in a container".
if ((want_docker)) && [[ -z "$target" ]]; then
  target="linux"
fi
[[ -n "$target" ]] || target="$host"

mkdir -p "$out"
out="$(cd -- "$out" && pwd -P)"

has_docker() {
  command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1
}

build_macos() {
  local args=(--out "$out")
  ((no_build)) && args+=(--no-build)
  ((universal)) && args+=(--universal)
  "$here/build-macos.sh" "${args[@]}"
}

build_linux_native() {
  local args=(--out "$out")
  ((no_build)) && args+=(--no-build)
  "$here/build-linux.sh" "${args[@]}"
}

build_linux_docker() {
  ((no_build)) && warn "--no-build is ignored for Docker builds"
  "$here/build-linux-docker.sh" --out "$out"
}

build_windows() {
  command -v cygpath >/dev/null 2>&1 || die "cygpath is required (run from Git Bash or MSYS2)"
  local script out_win shell
  script="$(cygpath -w "$here/build-windows.ps1")"
  out_win="$(cygpath -w "$out")"
  if command -v powershell.exe >/dev/null 2>&1; then
    shell="powershell.exe"
  elif command -v powershell >/dev/null 2>&1; then
    shell="powershell"
  else
    die "PowerShell was not found; run dist\\build-windows.ps1 directly"
  fi
  local args=(-NoProfile -ExecutionPolicy Bypass -File "$script" -OutDir "$out_win")
  ((no_build)) && args+=(-NoBuild)
  "$shell" "${args[@]}"
}

summary() {
  local found=0 f
  for f in "$out"/*.dmg "$out"/*.deb "$out"/*.exe; do
    [[ -e "$f" ]] || continue
    found=1
    say "artifact: $f"
  done
  ((found)) || warn "no artifacts were produced in $out"
}

case "$target" in
  macos)
    [[ "$host" == "macos" ]] || die "the macOS .dmg must be built on macOS (current host: $host)"
    build_macos
    ;;
  linux)
    if [[ "$host" == "linux" ]]; then
      build_linux_native
    elif [[ "$host" == "macos" ]]; then
      if ((want_docker)) || has_docker; then
        build_linux_docker
      else
        die "Docker is needed to build the .deb on macOS; start Docker Desktop or run this on Ubuntu"
      fi
    else
      die "the Linux .deb must be built on Linux or in Docker on macOS (current host: $host)"
    fi
    ;;
  windows)
    [[ "$host" == "windows" ]] || die "the Windows installer must be built on Windows (current host: $host)"
    build_windows
    ;;
  all)
    built=0
    case "$host" in
      macos)
        build_macos
        built=1
        if ((want_docker)) || has_docker; then
          build_linux_docker
          built=1
        else
          warn "skipping the Linux .deb: start Docker Desktop or run ./dist/build.sh linux"
        fi
        warn "skipping the Windows installer: build it on Windows with dist\\build-windows.ps1"
        ;;
      linux)
        build_linux_native
        built=1
        warn "skipping the macOS .dmg: build it on macOS with ./dist/build.sh macos"
        warn "skipping the Windows installer: build it on Windows with dist\\build-windows.ps1"
        ;;
      windows)
        build_windows
        built=1
        warn "skipping the macOS .dmg and Linux .deb: build them on their own platforms"
        ;;
    esac
    ((built)) || die "nothing could be built on $host"
    ;;
  *)
    die "unknown target: $target"
    ;;
esac

summary
