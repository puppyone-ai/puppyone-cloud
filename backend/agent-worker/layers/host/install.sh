#!/bin/sh
# Idempotent PuppyOne Host layer (ADR-025 decision A: every new cloud computer
# carries a Host): the headless `puppyone-host` program from the image's
# assets, its private state directory, and a launcher that runs it with device
# keys in files and chat records in the Cloud. The Host enrolls itself with the
# one-time code the Cloud writes beside its state (`run.mjs host-enrollment`)
# and shares the workspace. sprites-init.mjs supervises the launcher.
# The Host's CLI steward installs the Agent CLIs the image's version manifest
# (agent-compute/catalog.json) pins, from registry.npmjs.org, as the Agent user.
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "host/install.sh must run as root" >&2
  exit 1
fi

AGENT_ROOT="${PUPPYONE_AGENT_ROOT:-/opt/puppyone-agent}"
BIN_DIR="${PUPPYONE_BIN_DIR:-/usr/local/bin}"
DATA_DIR="${PUPPYONE_HOST_DATA_DIR:-/var/lib/puppyone-host}"
SOURCE="${AGENT_ROOT}/host/bin/puppyone-host"

if [ ! -x "$SOURCE" ]; then
  echo "host/install.sh: the image has no puppyone-host at ${SOURCE}" >&2
  exit 1
fi

install -d "$BIN_DIR"
install -m 755 "$SOURCE" "${BIN_DIR}/puppyone-host"

# Device keys live here as private files: only the Agent user reads them.
install -d -m 700 "$DATA_DIR"
chown 1000:1000 "$DATA_DIR"

LAUNCHER="${BIN_DIR}/puppyone-host-start"
STAGING="${LAUNCHER}.staging"
cat > "$STAGING" <<LAUNCH
#!/bin/sh
# Starts this computer's PuppyOne Host. The deployment is the Cloud this
# computer belongs to (written with its enrollment code); until the Cloud has
# written it there is nothing to start, and the supervisor looks again.
set -eu
DATA="\${PUPPYONE_HOST_DATA_DIR:-${DATA_DIR}}"
DEPLOYMENT="\${PUPPYONE_HOST_DEPLOYMENT:-\$(cat "\$DATA/deployment" 2>/dev/null || true)}"
if [ -z "\$DEPLOYMENT" ]; then
  echo "puppyone-host-start: no Cloud deployment yet" >&2
  exit 75
fi
# What the Built-in Agent operates this computer's desktop with, where it has one.
export PUPPYONE_COMPUTER_DRIVER="${BIN_DIR}/cua-driver"
exec "${BIN_DIR}/puppyone-host" --headless --records cloud \\
  --data-dir "\$DATA" \\
  --deployment "\$DEPLOYMENT" \\
  --enroll-code-file "\$DATA/enroll-code" \\
  --share "\${PUPPYONE_HOST_SHARE:-/workspace}" \\
  --cli-manifest "${AGENT_ROOT}/agent-compute/catalog.json"
LAUNCH
chmod 755 "$STAGING"
mv -f "$STAGING" "$LAUNCHER"
