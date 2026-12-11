#!/usr/bin/env bash
# Installs a pinned gitleaks binary into .tools/ (repo-local, gitignored).
# The version and SHA-256 hashes are pinned here: a mismatched download is
# rejected, never installed.
set -euo pipefail

VERSION="8.30.1"
SHA_DARWIN_ARM64="b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5"
SHA_LINUX_X64="551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/.tools"

case "$(uname -s)_$(uname -m)" in
  Darwin_arm64)  PLATFORM="darwin_arm64"; SHA="$SHA_DARWIN_ARM64" ;;
  Linux_x86_64)  PLATFORM="linux_x64";    SHA="$SHA_LINUX_X64" ;;
  *) echo "install-gitleaks: unsupported platform $(uname -s) $(uname -m)" >&2; exit 1 ;;
esac

if [[ -x "$DEST/gitleaks" ]] && "$DEST/gitleaks" version 2>/dev/null | grep -qx "$VERSION"; then
  echo "gitleaks $VERSION already installed at $DEST/gitleaks"
  exit 0
fi

ARCHIVE="gitleaks_${VERSION}_${PLATFORM}.tar.gz"
URL="https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/${ARCHIVE}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

curl -fsSL --retry 3 -o "$TMP/$ARCHIVE" "$URL"
echo "$SHA  $TMP/$ARCHIVE" | shasum -a 256 -c - >/dev/null \
  || { echo "install-gitleaks: checksum mismatch for $ARCHIVE - refusing to install" >&2; exit 1; }

mkdir -p "$DEST"
tar -xzf "$TMP/$ARCHIVE" -C "$TMP" gitleaks
mv "$TMP/gitleaks" "$DEST/gitleaks"
chmod +x "$DEST/gitleaks"
echo "installed gitleaks $("$DEST/gitleaks" version) at $DEST/gitleaks"
