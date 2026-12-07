#!/bin/sh
# Idempotent on-demand Cloud Computer Desktop + non-snap Browser installer for
# Fly Sprites 1.0 (Ubuntu/Debian microVMs). Runs once as root on first Screen
# open; subsequent boots detect the persisted marker on the 100GB Sprite disk
# and return in ~0s.
set -eu

MARKER="/opt/puppyone-agent/.desktop-installed"
LOCK_FILE="/run/puppyone-desktop-install.lock"
INSTALL_VERSION="v1-desktop-1"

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
apt-get update -qq

# Core X11, TigerVNC, XFCE4 minimal desktop, AT-SPI, clipboard & screenshot tools.
apt-get install -y --no-install-recommends \
  tigervnc-standalone-server \
  dbus-x11 \
  at-spi2-core \
  libatspi2.0-0 \
  libatk-adaptor \
  x11-xserver-utils \
  xauth \
  libxkbcommon0 \
  libxi6 \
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
  fonts-wqy-microhei

# Optional theme/font/x264 packages vary slightly across Ubuntu 22.04/24.04 & Debian 12.
for pkg in arc-theme papirus-icon-theme librsvg2-common fonts-inter fonts-jetbrains-mono libx264-164 libx264-163; do
  if apt-cache show "$pkg" >/dev/null 2>&1; then
    apt-get install -y --no-install-recommends "$pkg" || true
  fi
done

# Install a non-snap browser (Google Chrome Stable .deb on amd64; Debian chromium fallback).
if ! have_browser; then
  arch="$(dpkg --print-architecture 2>/dev/null || uname -m)"
  if [ "$arch" = "amd64" ] || [ "$arch" = "x86_64" ]; then
    chrome_deb="/tmp/puppyone-google-chrome-stable.deb"
    rm -f "$chrome_deb"
    curl -fsSL --retry 3 --connect-timeout 15 --max-time 180 \
      "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb" \
      -o "$chrome_deb"
    apt-get install -y --no-install-recommends "$chrome_deb"
    rm -f "$chrome_deb"
  elif apt-cache show chromium >/dev/null 2>&1; then
    apt-get install -y --no-install-recommends chromium
  fi
fi

if ! have_browser; then
  echo "Failed to install a non-snap Chromium/Chrome browser" >&2
  exit 1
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

rm -rf /var/lib/apt/lists/*
printf '%s\n' "$INSTALL_VERSION" > "$MARKER"
chmod 644 "$MARKER"
sync
