import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_DESKTOP_ASSETS,
  desktopAutostart,
  desktopEnabled,
  ensureDesktopDefaults,
  ensureDesktopRunning,
} from './desktop-supervisor.mjs';

test('desktopEnabled and desktopAutostart parse feature/env flags cleanly', () => {
  assert.equal(desktopEnabled('desktop,screen_stream,browser'), true);
  assert.equal(desktopEnabled(' screen_stream , desktop '), true);
  assert.equal(desktopEnabled('screen_stream,browser'), false);
  assert.equal(desktopEnabled(''), false);
  assert.equal(desktopEnabled(undefined), false);
  assert.equal(desktopAutostart({}), false);
  assert.equal(desktopAutostart({ PUPPYONE_DESKTOP_AUTOSTART: '0' }), false);
  assert.equal(desktopAutostart({ PUPPYONE_DESKTOP_AUTOSTART: '1' }), true);
  assert.equal(desktopAutostart({ PUPPYONE_DESKTOP_AUTOSTART: 'true' }), true);
});

test('ensureDesktopRunning lazy-starts once and fast-paths once running', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'puppyone-desktop-lazy-'));
  const socketPath = join(dir, 'vnc.sock');
  const pidFile = join(dir, 'supervisor.pid');
  const lockDir = join(dir, 'start.lock');
  try {
    let spawns = 0;
    const spawnSupervisor = async () => {
      spawns += 1;
      await writeFile(pidFile, `${process.pid}\n`, 'utf8');
      setTimeout(() => {
        void writeFile(socketPath, '', 'utf8');
      }, 30);
    };

    // Concurrent first callers must spawn at most one supervisor and both succeed.
    const [a, b] = await Promise.all([
      ensureDesktopRunning({ socketPath, pidFile, lockDir, timeoutMs: 2000, pollMs: 15, spawnSupervisor }),
      ensureDesktopRunning({ socketPath, pidFile, lockDir, timeoutMs: 2000, pollMs: 15, spawnSupervisor }),
    ]);
    assert.equal(spawns, 1);
    assert.equal(a.socketPath, socketPath);
    assert.equal(b.socketPath, socketPath);
    assert.equal(a.started || b.started, true);

    // Subsequent call takes the instant already-running fast path with zero spawns.
    const third = await ensureDesktopRunning({
      socketPath,
      pidFile,
      lockDir,
      timeoutMs: 2000,
      pollMs: 15,
      spawnSupervisor,
    });
    assert.equal(third.started, false);
    assert.equal(spawns, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('curated Grokbot-style XFCE defaults seed cleanly and stay idempotent', async () => {
  const home = await mkdtemp(join(tmpdir(), 'puppyone-desktop-home-'));
  try {
    const first = await ensureDesktopDefaults({ homeDir: home, owner: null });
    assert.equal(first.applied, true);
    assert.equal(first.profile.id, 'puppyone-dark-xfce');
    assert.equal(first.profile.gtk_theme, 'Arc-Dark');
    assert.equal(first.profile.icon_theme, 'Papirus-Dark');

    // Panel config must define a single bottom-anchored panel with centered launchers + clock.
    const panelXml = await readFile(
      join(home, '.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml'),
      'utf8',
    );
    assert.match(panelXml, /name="panel-1"/);
    assert.doesNotMatch(panelXml, /name="panel-2"/);
    assert.match(panelXml, /value="p=8;x=0;y=0"/);
    assert.match(panelXml, /value="whiskermenu"/);
    assert.match(panelXml, /value="chromium\.desktop"/);
    assert.match(panelXml, /value="thunar\.desktop"/);
    assert.match(panelXml, /value="terminal\.desktop"/);
    assert.match(panelXml, /value="clock"/);

    // Wallpaper and iconless desktop settings must be seeded.
    const desktopXml = await readFile(
      join(home, '.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-desktop.xml'),
      'utf8',
    );
    assert.match(desktopXml, /wallpaper-dark\.png/);
    assert.match(desktopXml, /name="monitorVNC-0"/);
    assert.match(desktopXml, /name="style" type="int" value="0"/);

    // Compositing stays disabled for smooth headless VNC streaming.
    const xfwmXml = await readFile(
      join(home, '.config/xfce4/xfconf/xfce-perchannel-xml/xfwm4.xml'),
      'utf8',
    );
    assert.match(xfwmXml, /name="use_compositing" type="bool" value="false"/);
    assert.match(xfwmXml, /name="theme" type="string" value="Arc-Dark"/);

    // Launcher .desktop entries must be executable (0755) to avoid XFCE untrusted prompts.
    for (const rel of [
      '.config/xfce4/panel/launcher-2/chromium.desktop',
      '.config/xfce4/panel/launcher-3/thunar.desktop',
      '.config/xfce4/panel/launcher-4/terminal.desktop',
    ]) {
      const info = await stat(join(home, rel));
      assert.equal(info.mode & 0o111, 0o111, `${rel} must be executable`);
    }

    // Subsequent boots preserve user customizations once profile marker is stamped.
    const customPanel = panelXml + '\n<!-- user customized -->\n';
    const panelPath = join(home, '.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml');
    await writeFile(panelPath, customPanel, 'utf8');
    const second = await ensureDesktopDefaults({ homeDir: home, owner: null });
    assert.equal(second.applied, false);
    assert.equal(second.reason, 'already_configured');
    assert.equal(await readFile(panelPath, 'utf8'), customPanel);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('desktop assets include valid PNG wallpaper and executable chromium wrapper', async () => {
  const wallpaper = await readFile(join(DEFAULT_DESKTOP_ASSETS, 'wallpaper-dark.png'));
  assert.deepEqual(
    [...wallpaper.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    'wallpaper-dark.png must be a valid PNG',
  );
  const chromiumWrapper = await readFile(join(DEFAULT_DESKTOP_ASSETS, 'bin/puppyone-chromium'), 'utf8');
  assert.match(chromiumWrapper, /--no-sandbox/);
  assert.match(chromiumWrapper, /--disable-dev-shm-usage/);
  assert.match(chromiumWrapper, /--no-first-run/);
});

test('runtime manifest declares unified desktop capabilities for base and desktop profiles', async () => {
  const workerDir = new URL('.', import.meta.url).pathname;
  const manifestPath = join(workerDir, 'runtime-manifest.json');
  const hadOriginal = await readFile(manifestPath, 'utf8').catch(() => null);
  try {
    execFileSync(process.execPath, ['write-runtime-manifest.mjs'], {
      cwd: workerDir,
      env: { ...process.env, PUPPYONE_SANDBOX_PROFILE: 'base' },
    });
    const baseManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(baseManifest.profile, 'base');
    assert.ok(baseManifest.capabilities.includes('desktop'));
    assert.ok(baseManifest.capabilities.includes('screen_stream'));
    assert.ok(baseManifest.capabilities.includes('browser'));

    execFileSync(process.execPath, ['write-runtime-manifest.mjs'], {
      cwd: workerDir,
      env: { ...process.env, PUPPYONE_SANDBOX_PROFILE: 'desktop' },
    });
    const desktopManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(desktopManifest.profile, 'desktop');
    assert.ok(desktopManifest.capabilities.includes('desktop'));
    assert.ok(desktopManifest.capabilities.includes('screen_stream'));
    assert.ok(desktopManifest.capabilities.includes('browser'));
    assert.notEqual(desktopManifest.build_id, baseManifest.build_id);
  } finally {
    if (hadOriginal !== null) {
      await writeFile(manifestPath, hadOriginal, 'utf8');
    } else {
      await rm(manifestPath, { force: true });
    }
  }
});
