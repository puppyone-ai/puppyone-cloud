#!/bin/sh
# Idempotent computer-use CLI wrappers, Agent skills, and cua-driver config layer.
# Installed at creation so Agents always have cua-driver, puppyone-desktop, and SKILL.md.
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "computer-use/install.sh must run as root" >&2
  exit 1
fi

AGENT_ROOT="${PUPPYONE_AGENT_ROOT:-/opt/puppyone-agent}"
ASSETS_DIR="${AGENT_ROOT}/screen/assets"
BIN_DIR="${PUPPYONE_BIN_DIR:-/usr/local/bin}"
HOME_DIR="${PUPPYONE_AGENT_HOME:-/home/node}"

install -d "$BIN_DIR"
install -m 755 "${ASSETS_DIR}/bin/cua-driver" "${BIN_DIR}/cua-driver"
install -m 755 "${ASSETS_DIR}/bin/puppyone-desktop" "${BIN_DIR}/puppyone-desktop"

SKILL_SRC="${ASSETS_DIR}/skills/computer-use/SKILL.md"
for base_dir in "${HOME_DIR}/.claude" "${HOME_DIR}/.agents"; do
  skill_dir="${base_dir}/skills/computer-use"
  mkdir -p "$skill_dir"
  install -m 644 "$SKILL_SRC" "${skill_dir}/SKILL.md"
  chown -R 1000:1000 "$base_dir"
done

CUA_CFG_DIR="${HOME_DIR}/.cua-driver"
CUA_CFG="${CUA_CFG_DIR}/config.json"
mkdir -p "$CUA_CFG_DIR"
if [ ! -f "$CUA_CFG" ]; then
  printf '{\n  "telemetry_enabled": false\n}\n' > "$CUA_CFG"
  chmod 644 "$CUA_CFG"
fi
chown -R 1000:1000 "$CUA_CFG_DIR"
