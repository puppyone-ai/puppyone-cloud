#!/bin/sh
# Read-only fast health check for computer-use layer (<1s).
set -eu

BIN_DIR="${PUPPYONE_BIN_DIR:-/usr/local/bin}"
HOME_DIR="${PUPPYONE_AGENT_HOME:-/home/node}"

[ -x "${BIN_DIR}/cua-driver" ]
[ -x "${BIN_DIR}/puppyone-desktop" ]
[ -s "${HOME_DIR}/.claude/skills/computer-use/SKILL.md" ]
[ -s "${HOME_DIR}/.agents/skills/computer-use/SKILL.md" ]
[ -s "${HOME_DIR}/.cua-driver/config.json" ]
