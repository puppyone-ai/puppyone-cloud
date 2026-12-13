#!/bin/sh
# Read-only fast health check for system-base layer (<1s).
set -eu

for tool in git rg rsync setpriv nft mountpoint fd; do
  command -v "$tool" >/dev/null 2>&1 || exit 1
done

git --version >/dev/null 2>&1
rg --version >/dev/null 2>&1
fd --version >/dev/null 2>&1
