#!/bin/sh
# Desktop layer delegates directly to screen/install-runtime-v1.sh without
# duplicating the apt package list.
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "desktop/install.sh must run as root" >&2
  exit 1
fi

AGENT_ROOT="${PUPPYONE_AGENT_ROOT:-/opt/puppyone-agent}"
exec /bin/sh "${AGENT_ROOT}/screen/install-runtime-v1.sh"
