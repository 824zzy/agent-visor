#!/bin/bash
# Sparkle's binary target at revision 21d8df80440b1ca3b65fa82e40782f1e5a9e6ba2.
# Keep the version and checksum in sync with the upstream Package.swift.
set -euo pipefail
umask 077
case "${1:-}" in
    sign_update|generate_keys) tool="$1"; shift ;;
    *) echo "Expected sign_update or generate_keys" >&2; exit 2 ;;
esac
version=2.9.0
checksum=44a0d5a00d5bfb6c2ad1755a92b694d948876d61ad44f35a0119eb0e7ace4b65
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cache="${AV_RELEASE_DERIVED:-$root/build/release-tools}"
mkdir -p "$cache"
work="$(mktemp -d "$cache/sparkle.XXXXXXXX")"
trap 'rm -rf "$work"' EXIT
archive="$cache/Sparkle-$version.zip"
if [[ -f "$archive" ]]; then
    cp "$archive" "$work/tools.zip"
else
    curl --fail --silent --show-error --location --proto '=https' --retry 3 \
        "https://github.com/sparkle-project/Sparkle/releases/download/$version/Sparkle-for-Swift-Package-Manager.zip" \
        --output "$work/tools.zip"
fi
if [[ "$(shasum -a 256 "$work/tools.zip" | awk '{print $1}')" != "$checksum" ]]; then
    echo "Sparkle checksum mismatch. Check or remove $archive before retrying." >&2
    exit 1
fi
ditto -x -k "$work/tools.zip" "$work/tools"
mv -f "$work/tools.zip" "$archive"
"$work/tools/bin/$tool" "$@"
