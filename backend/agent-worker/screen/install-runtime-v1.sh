#!/bin/sh
# Idempotent on-demand Cloud Computer Desktop + non-snap Browser installer for
# Fly Sprites 1.0 (Ubuntu/Debian microVMs). Runs once as root on first Screen
# open; subsequent boots detect the persisted marker on the 100GB Sprite disk
# and return in ~0s.
set -eu

MARKER="/opt/puppyone-agent/.desktop-installed"
LOCK_FILE="/run/puppyone-desktop-install.lock"
INSTALL_LOG="/tmp/puppyone-desktop-install.log"
DPKG_SPEED_CFG="/etc/dpkg/dpkg.cfg.d/99-puppyone-desktop-install"
INSTALL_VERSION="v1-desktop-2"

if [ "$(id -u)" -ne 0 ]; then
  echo "install-runtime-v1.sh must run as root" >&2
  exit 1
fi

is_real_browser() {
  bin_path="$1"
  [ -x "$bin_path" ] || return 1
  # Ubuntu's chromium-browser apt package is a snap stub that fails in microVMs.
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

fast_check() {
  [ -f "$MARKER" ] \
    && command -v Xvnc >/dev/null 2>&1 \
    && command -v startxfce4 >/dev/null 2>&1 \
    && command -v dbus-daemon >/dev/null 2>&1 \
    && [ -x /usr/local/bin/puppyone-chromium ] \
    && have_browser
}

if fast_check; then
  exit 0
fi

mkdir -p /run
exec 9>"$LOCK_FILE"
if command -v flock >/dev/null 2>&1; then
  flock 9
fi

# Re-check after acquiring lock in case a concurrent viewer finished installing.
if fast_check; then
  exit 0
fi

cleanup() {
  rc=$?
  rm -f /tmp/puppyone-google-chrome-stable.deb "$DPKG_SPEED_CFG"
  if [ "$rc" -ne 0 ] && [ -f "$INSTALL_LOG" ]; then
    echo "=== install-runtime-v1.sh failed (tail of $INSTALL_LOG) ===" >&2
    tail -n 60 "$INSTALL_LOG" >&2 || true
  fi
  exit "$rc"
}
trap cleanup EXIT

# Ensure UID/GID 1000 exists in /etc/passwd for dbus-daemon and XFCE4.
if ! getent group 1000 >/dev/null 2>&1; then
  groupadd -g 1000 node || true
fi
if ! getent passwd 1000 >/dev/null 2>&1; then
  useradd -u 1000 -g 1000 -d /home/node -s /bin/bash -M node || true
fi
mkdir -p /home/node/.pi
chown 1000:1000 /home/node /home/node/.pi

export DEBIAN_FRONTEND=noninteractive
: > "$INSTALL_LOG"

# Download Chrome .deb in parallel with apt-get update on amd64 to cut cold install latency.
arch="$(dpkg --print-architecture 2>/dev/null || uname -m)"
chrome_deb="/tmp/puppyone-google-chrome-stable.deb"
rm -f "$chrome_deb"
chrome_pid=""
if ! have_browser && { [ "$arch" = "amd64" ] || [ "$arch" = "x86_64" ]; }; then
  curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 \
    "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb" \
    -o "$chrome_deb" >>"$INSTALL_LOG" 2>&1 &
  chrome_pid=$!
fi

# An earlier attempt cut off by a pause or crash leaves dpkg half-configured, and
# every later install fails until it is finished. Both commands are no-ops otherwise.
rm -f "$DPKG_SPEED_CFG"
dpkg --configure -a >>"$INSTALL_LOG" 2>&1 </dev/null || true

apt-get update -qq >>"$INSTALL_LOG" 2>&1
# Packages an interrupted unpack left half-installed or "reinstall required" block
# every later apt run, and dpkg --configure -a cannot finish them: reinstall them.
broken_pkgs="$(dpkg-query -W -f='${db:Status-Abbrev}|${binary:Package}\n' 2>/dev/null \
  | awk -F'|' 'substr($1,2,1)=="H" || substr($1,3,1)=="R" {print $2}')"
if [ -n "$broken_pkgs" ]; then
  # shellcheck disable=SC2086
  apt-get install -y -qq --reinstall $broken_pkgs >>"$INSTALL_LOG" 2>&1 </dev/null \
    || dpkg --remove --force-remove-reinstreq $broken_pkgs >>"$INSTALL_LOG" 2>&1 \
    || true
fi
apt-get install -y -qq -f >>"$INSTALL_LOG" 2>&1 </dev/null || true

if [ -n "$chrome_pid" ]; then
  wait "$chrome_pid"
fi

# Collect optional packages available on this Ubuntu/Debian release into ONE apt pass.
# Deliberately omits papirus-icon-theme (~195 MB / ~80k tiny files) on Sprites 1.0
# so first-time on-demand Desktop install stays fast (~110s vs >300s).
opt_pkgs=""
for pkg in arc-theme librsvg2-common fonts-inter fonts-jetbrains-mono libx264-165 libx264-164 libx264-163; do
  if apt-cache show "$pkg" >/dev/null 2>&1; then
    opt_pkgs="$opt_pkgs $pkg"
  fi
done

browser_arg=""
if ! have_browser; then
  if [ -f "$chrome_deb" ]; then
    browser_arg="$chrome_deb"
  elif apt-cache show chromium >/dev/null 2>&1; then
    browser_arg="chromium"
  fi
fi

# Skip per-file dpkg fsync on FlyFS during bulk unpack; a single sync runs at the end.
printf 'force-unsafe-io\n' > "$DPKG_SPEED_CFG"

# Single combined apt-get install (core X11, TigerVNC, XFCE4 minimal desktop,
# AT-SPI, clipboard/screenshot tools, optional themes/fonts, and non-snap browser).
# shellcheck disable=SC2086
apt-get install -y -qq --no-install-recommends \
  -o Dpkg::Options::="--force-confdef" \
  -o Dpkg::Options::="--force-confold" \
  tigervnc-standalone-server \
  dbus-x11 \
  at-spi2-core \
  libatspi2.0-0 \
  libatk-adaptor \
  x11-xserver-utils \
  xauth \
  libxkbcommon0 \
  libxi6 \
  libxtst6 \
  libxdamage1 \
  xfce4-session \
  xfwm4 \
  xfce4-panel \
  xfdesktop4 \
  xfce4-settings \
  xfce4-terminal \
  thunar \
  xfce4-whiskermenu-plugin \
  xdotool \
  scrot \
  xclip \
  ca-certificates \
  curl \
  fonts-dejavu-core \
  fonts-wqy-microhei \
  $opt_pkgs \
  $browser_arg </dev/null >>"$INSTALL_LOG" 2>&1

if ! have_browser; then
  echo "Failed to install a non-snap Chromium/Chrome browser" >&2
  exit 1
fi

# Refresh dynamic linker cache so bundled /usr/local/lib/libx264.so.164 resolves cleanly.
if command -v ldconfig >/dev/null 2>&1; then
  ldconfig || true
fi

# Install PuppyOne dark XFCE4 profile, wrappers, and browser policy.
chmod 755 /opt/puppyone-agent/screen/install.sh
/opt/puppyone-agent/screen/install.sh

# Mirror managed policy into Chrome's policy directory when Google Chrome is used.
if [ -f /etc/chromium/policies/managed/puppyone.json ]; then
  install -d /etc/opt/chrome/policies/managed
  install -m 644 /etc/chromium/policies/managed/puppyone.json /etc/opt/chrome/policies/managed/puppyone.json
fi

# Verify installed screen assets & wrappers.
/usr/local/bin/node /opt/puppyone-agent/screen/verify.mjs --installed

rm -rf /var/lib/apt/lists/* "$INSTALL_LOG"
printf '%s\n' "$INSTALL_VERSION" > "$MARKER"
chmod 644 "$MARKER"
sync "$MARKER" || true
