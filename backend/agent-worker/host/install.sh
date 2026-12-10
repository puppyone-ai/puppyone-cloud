#!/bin/sh
# Idempotent PuppyOne Host layer: the headless `puppyone-host` program from the
# image's assets, its private state directory, and a launcher that runs it with
# device keys in files and chat records in the Cloud (host-migration step 6).
# The Host's CLI steward installs the pinned Agent CLIs from registry.npmjs.org.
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
# computer was provisioned for; the Host refuses to start without it.
set -eu
: "\${PUPPYONE_HOST_DEPLOYMENT:?PUPPYONE_HOST_DEPLOYMENT is the Cloud API base}"
exec "${BIN_DIR}/puppyone-host" --headless --records cloud \\
  --data-dir "\${PUPPYONE_HOST_DATA_DIR:-${DATA_DIR}}" \\
  --deployment "\${PUPPYONE_HOST_DEPLOYMENT}"
LAUNCH
chmod 755 "$STAGING"
mv -f "$STAGING" "$LAUNCHER"
