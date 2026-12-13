#!/bin/sh
# Read-only fast health check for desktop layer (<1s).
set -eu

AGENT_ROOT="${PUPPYONE_AGENT_ROOT:-/opt/puppyone-agent}"
NODE_BIN="${PUPPYONE_NODE_BIN:-/usr/local/bin/node}"
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node)"
fi

is_real_browser() {
  bin_path="$1"
  [ -x "$bin_path" ] || return 1
  if head -c 4096 "$bin_path" 2>/dev/null | grep -qi "snap"; then
    return 1
  fi
  return 0
}

have_browser() {
  is_real_browser /usr/bin/google-chrome-stable && return 0
  is_real_browser /usr/bin/chromium && return 0
  is_real_browser /usr/bin/google-chrome && return 0
  return 1
}

command -v Xvnc >/dev/null 2>&1
command -v startxfce4 >/dev/null 2>&1
command -v dbus-daemon >/dev/null 2>&1
have_browser
"$NODE_BIN" "${AGENT_ROOT}/screen/verify.mjs" --installed >/dev/null
