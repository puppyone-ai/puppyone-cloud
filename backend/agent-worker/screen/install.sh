#!/bin/sh
# Install PuppyOne Cloud Computer Screen assets (XFCE4 theme/session, dark
# wallpaper, container-safe Chromium wrapper & policy) into system paths during
# Docker image build.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ASSETS_DIR="$SCRIPT_DIR/assets"

install -d \
  /usr/share/backgrounds/puppyone \
  /etc/chromium/policies/managed \
  /usr/share/xfce4/helpers \
  /etc/xdg/gtk-3.0 \
  /etc/xdg/xfce4/panel \
  /etc/xdg/xfce4/terminal \
  /etc/xdg/xfce4/xfconf/xfce-perchannel-xml

install -m 644 "$ASSETS_DIR/wallpaper-dark.png" /usr/share/backgrounds/puppyone/wallpaper-dark.png
if [ -d /usr/share/backgrounds/xfce ]; then
  for bg in /usr/share/backgrounds/xfce/*; do
    [ -e "$bg" ] && ln -sf /usr/share/backgrounds/puppyone/wallpaper-dark.png "$bg"
  done
fi

install -m 755 "$ASSETS_DIR/bin/puppyone-chromium" /usr/local/bin/puppyone-chromium
install -m 755 "$ASSETS_DIR/bin/puppyone-desktop" /usr/local/bin/puppyone-desktop
install -m 755 "$ASSETS_DIR/bin/cua-driver" /usr/local/bin/cua-driver
install -m 644 "$ASSETS_DIR/chromium/policy.json" /etc/chromium/policies/managed/puppyone.json
install -m 644 "$ASSETS_DIR/xfce4/helpers/puppyone-chromium.desktop" /usr/share/xfce4/helpers/puppyone-chromium.desktop
install -m 644 "$ASSETS_DIR/gtk-3.0/settings.ini" /etc/xdg/gtk-3.0/settings.ini
install -m 644 "$ASSETS_DIR/xfce4/helpers.rc" /etc/xdg/xfce4/helpers.rc
install -m 644 "$ASSETS_DIR/xfce4/terminal/terminalrc" /etc/xdg/xfce4/terminal/terminalrc
install -m 644 "$ASSETS_DIR/xfce4/xfconf/xfce-perchannel-xml/"*.xml /etc/xdg/xfce4/xfconf/xfce-perchannel-xml/
install -m 644 "$ASSETS_DIR/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml" /etc/xdg/xfce4/panel/default.xml
chmod 755 "$ASSETS_DIR"/xfce4/panel/launcher-*/*.desktop
