/** Static contract verifier for Cloud Computer Screen assets.
 *
 * Runs at Docker image build time (with `--installed`) and in unit tests so a
 * broken XFCE session/panel/wallpaper/Chromium asset fails the build before it
 * can ever ship to a Cloud Computer VM.
 */
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_SCREEN_ASSETS,
  DEFAULT_SCREEN_DIR,
  hasValidFailsafeSession,
} from './profile.mjs';

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const LAUNCHER_FILES = [
  'xfce4/panel/launcher-2/chromium.desktop',
  'xfce4/panel/launcher-3/thunar.desktop',
  'xfce4/panel/launcher-4/terminal.desktop',
];

async function verifySessionXml(path) {
  const xml = await readFile(path, 'utf8');
  assert.ok(
    hasValidFailsafeSession(xml),
    `${path} must define FailsafeSessionName="Failsafe", IsFailsafe=true, and all core XFCE clients`,
  );
}

export async function verifyScreenAssets({
  screenDir = DEFAULT_SCREEN_DIR,
  assetsDir = DEFAULT_SCREEN_ASSETS,
  installed = false,
} = {}) {
  const profile = JSON.parse(await readFile(join(screenDir, 'profile.json'), 'utf8'));
  assert.equal(profile.id, 'puppyone-dark-xfce');
  assert.ok(Number.isInteger(profile.schema_version) && profile.schema_version >= 2,
    'profile.json schema_version must be >= 2');

  const xfconfDir = join(assetsDir, 'xfce4', 'xfconf', 'xfce-perchannel-xml');
  await verifySessionXml(join(xfconfDir, 'xfce4-session.xml'));

  const panelXml = await readFile(join(xfconfDir, 'xfce4-panel.xml'), 'utf8');
  assert.match(panelXml, /name="panel-1"/);
  assert.doesNotMatch(panelXml, /name="panel-2"/);
  assert.match(panelXml, /value="p=8;x=0;y=0"/);
  assert.match(panelXml, /value="whiskermenu"/);
  assert.match(panelXml, /value="chromium\.desktop"/);
  assert.match(panelXml, /value="thunar\.desktop"/);
  assert.match(panelXml, /value="terminal\.desktop"/);
  assert.match(panelXml, /value="clock"/);

  const desktopXml = await readFile(join(xfconfDir, 'xfce4-desktop.xml'), 'utf8');
  assert.match(desktopXml, /wallpaper-dark\.png/);
  assert.match(desktopXml, /name="monitorVNC-0"/);
  assert.match(desktopXml, /name="style" type="int" value="0"/);

  const xfwmXml = await readFile(join(xfconfDir, 'xfwm4.xml'), 'utf8');
  assert.match(xfwmXml, /name="use_compositing" type="bool" value="false"/);
  assert.match(xfwmXml, /name="theme" type="string" value="Arc-Dark"/);

  const xsettingsXml = await readFile(join(xfconfDir, 'xsettings.xml'), 'utf8');
  assert.match(xsettingsXml, /name="ThemeName" type="string" value="Arc-Dark"/);
  assert.match(xsettingsXml, /name="IconThemeName" type="string" value="Papirus-Dark"/);

  const wallpaper = await readFile(join(assetsDir, 'wallpaper-dark.png'));
  assert.deepEqual([...wallpaper.subarray(0, 8)], PNG_MAGIC, 'wallpaper-dark.png must be a valid PNG');

  const chromiumWrapper = await readFile(join(assetsDir, 'bin/puppyone-chromium'), 'utf8');
  assert.match(chromiumWrapper, /--no-sandbox/);
  assert.match(chromiumWrapper, /--disable-dev-shm-usage/);
  assert.match(chromiumWrapper, /--no-first-run/);
  assert.match(chromiumWrapper, /--remote-debugging-address=127\.0\.0\.1/);
  assert.match(chromiumWrapper, /--remote-debugging-port=9222/);
  assert.match(chromiumWrapper, /--force-renderer-accessibility/);

  const cuaWrapper = await readFile(join(assetsDir, 'bin/cua-driver'), 'utf8');
  assert.match(cuaWrapper, /\/usr\/local\/libexec\/cua-driver/);
  assert.match(cuaWrapper, /cua-driver\.sock/);

  for (const rel of LAUNCHER_FILES) {
    const entry = await readFile(join(assetsDir, rel), 'utf8');
    assert.match(entry, /^Exec=/m, `${rel} must define an Exec= entry`);
  }

  if (installed) {
    await verifySessionXml('/etc/xdg/xfce4/xfconf/xfce-perchannel-xml/xfce4-session.xml');
    for (const binPath of [
      '/usr/local/bin/puppyone-chromium',
      '/usr/local/bin/puppyone-desktop',
      '/usr/local/bin/puppyone-stream',
      '/usr/local/bin/cua-driver',
      '/usr/local/libexec/cua-driver',
    ]) {
      const binInfo = await stat(binPath);
      assert.equal(binInfo.mode & 0o111, 0o111, `${binPath} must be executable`);
    }
    for (const rel of LAUNCHER_FILES) {
      const info = await stat(join(assetsDir, rel));
      assert.equal(info.mode & 0o111, 0o111, `${rel} must be executable (0755)`);
    }
  }

  return { ok: true, profile };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const installed = process.argv.includes('--installed');
  const result = await verifyScreenAssets({ installed });
  console.log(`Screen assets verified (${result.profile.id} v${result.profile.schema_version}${installed ? ', installed' : ''}).`);
}
