#!/bin/sh
# Read-only fast health check for the PuppyOne Host layer (<1s).
set -eu

BIN_DIR="${PUPPYONE_BIN_DIR:-/usr/local/bin}"
DATA_DIR="${PUPPYONE_HOST_DATA_DIR:-/var/lib/puppyone-host}"

[ -x "${BIN_DIR}/puppyone-host" ]
[ -x "${BIN_DIR}/puppyone-host-start" ]
[ -d "$DATA_DIR" ]
[ "$(stat -c %a "$DATA_DIR" 2>/dev/null || stat -f %Lp "$DATA_DIR")" = "700" ]
