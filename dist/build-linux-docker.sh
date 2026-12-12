#!/usr/bin/env bash
# Build the Linux .deb in an Ubuntu Docker container. This is the macOS path
# used by dist/build.sh linux; on Ubuntu run dist/build-linux.sh instead.
#
# Usage:
#   ./dist/build-linux-docker.sh [--out DIR]
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
root="$(cd -- "$here/.." && pwd -P)"

say() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

out="$here"
while (($#)); do
  case "$1" in
    --out)
      [[ $# -ge 2 ]] || die "--out needs a directory"
      out="$2"
      shift
      ;;
    -h|--help)
      awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done

command -v docker >/dev/null 2>&1 || die "Docker was not found. Install Docker Desktop or run this on Ubuntu."
docker info >/dev/null 2>&1 || die "the Docker daemon is not running. Start Docker Desktop and retry."

mkdir -p "$out"
out="$(cd -- "$out" && pwd -P)"

image="${ESP_LINUX_IMAGE:-esp-linux-builder:latest}"
cache_volume="${ESP_LINUX_CACHE_VOLUME:-esp-linux-target-$(uname -m)}"

say "building the Linux build image ($image)"
docker build -q -f "$here/Dockerfile.linux" -t "$image" "$here"

say "running the .deb build in Ubuntu"
docker run --rm \
  -v "$root:/src:ro" \
  -v "$out:/out" \
  -v "$cache_volume:/tmp/target" \
  -e CARGO_TARGET_DIR=/tmp/target \
  -w /src \
  "$image" \
  bash ./dist/build-linux.sh --out /out

# On a Linux host Docker writes the mounted directory as root; hand the
# artifacts back to the invoking user. On Docker Desktop for macOS this is
# already mapped to the host user.
if [[ "$(uname -s)" == "Linux" ]]; then
  docker run --rm -v "$out:/out" "$image" \
    chown -R "$(id -u):$(id -g)" /out >/dev/null || true
fi

for deb in "$out"/*.deb; do
  [[ -e "$deb" ]] || continue
  say "built $deb ($(du -h "$deb" | cut -f1))"
done
