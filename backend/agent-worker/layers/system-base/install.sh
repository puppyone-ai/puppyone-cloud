#!/bin/sh
# Idempotent base system tooling layer for Fly Sprites 1.0 Ubuntu VMs.
# UID/GID 1000 creation stays in bootstrap.py because bundle extraction needs it.
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "system-base/install.sh must run as root" >&2
  exit 1
fi

need_apt=0
for tool in git rg rsync setpriv nft mountpoint; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    need_apt=1
    break
  fi
done
if [ "$need_apt" -eq 0 ]; then
  if ! command -v fd >/dev/null 2>&1 && ! command -v fdfind >/dev/null 2>&1; then
    need_apt=1
  fi
fi

if [ "$need_apt" -eq 1 ]; then
  export DEBIAN_FRONTEND=noninteractive
  # Finish an install an earlier pause or crash cut off; a no-op otherwise.
  dpkg --configure -a </dev/null || true
  apt-get update -qq
  # Half-installed or "reinstall required" packages need a reinstall, not a configure.
  broken_pkgs="$(dpkg-query -W -f='${db:Status-Abbrev}|${binary:Package}\n' 2>/dev/null \
    | awk -F'|' 'substr($1,2,1)=="H" || substr($1,3,1)=="R" {print $2}')"
  if [ -n "$broken_pkgs" ]; then
    # shellcheck disable=SC2086
    apt-get install -y -qq --reinstall $broken_pkgs </dev/null \
      || dpkg --remove --force-remove-reinstreq $broken_pkgs \
      || true
  fi
  apt-get install -y -qq -f --no-install-recommends \
    git \
    ca-certificates \
    fd-find \
    ripgrep \
    rsync \
    util-linux \
    nftables </dev/null
  rm -rf /var/lib/apt/lists/*
fi

if ! command -v fd >/dev/null 2>&1 && command -v fdfind >/dev/null 2>&1; then
  ln -sf "$(command -v fdfind)" /usr/local/bin/fd
fi
