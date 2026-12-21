import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_SCREEN_ASSETS,
  ensureScreenProfile,
  hasValidFailsafeSession,
} from '../profile.mjs';
import {
  COMPUTER_USE_PROMPT,
  DESKTOP_DISPLAY,
  DESKTOP_GEOMETRY,
  screenAutostart,
  screenAvailable,
  screenEnabled,
  screenRuntimeEnv,
} from '../supervisor.mjs';
import { verifyScreenAssets } from '../verify.mjs';

const BROKEN_V1_SESSION_XML = `<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfce4-session" version="1.0">
  <property name="general" type="empty">
    <property name="FailsafeSessionName" type="string" value="Failsafe"/>
  </property>
</channel>
`;

test('screenEnabled and screenAutostart parse flags cleanly', () => {
  assert.equal(screenEnabled('desktop,screen_stream,browser'), true);
  assert.equal(screenEnabled(' screen_stream , desktop '), true);
  assert.equal(screenEnabled('screen_stream,browser'), false);
  assert.equal(screenEnabled(''), false);
  assert.equal(screenEnabled(undefined), false);

  assert.equal(screenAutostart({}), false);
  assert.equal(screenAutostart({ PUPPYONE_DESKTOP_AUTOSTART: '0' }), false);
  assert.equal(screenAutostart({ PUPPYONE_DESKTOP_AUTOSTART: '1' }), true);
  assert.equal(screenAutostart({ PUPPYONE_DESKTOP_AUTOSTART: 'true' }), true);
});

test('verifyScreenAssets validates bundled assets and rejects missing Failsafe section', async () => {
  const result = await verifyScreenAssets();
  assert.equal(result.ok, true);
  assert.equal(result.profile.schema_version, 2);

  assert.equal(hasValidFailsafeSession(BROKEN_V1_SESSION_XML), false);
  const bundledSession = await readFile(
    join(DEFAULT_SCREEN_ASSETS, 'xfce4/xfconf/xfce-perchannel-xml/xfce4-session.xml'),
    'utf8',
  );
  assert.equal(hasValidFailsafeSession(bundledSession), true);
});

test('first boot seeds dark minimal XFCE4 defaults cleanly and stays idempotent', async () => {
  const home = await mkdtemp(join(tmpdir(), 'puppyone-screen-home-'));
  try {
    const first = await ensureScreenProfile({ homeDir: home, owner: null });
    assert.equal(first.applied, true);
    assert.equal(first.migrated, false);
    assert.equal(first.profile.id, 'puppyone-dark-xfce');
    assert.equal(first.profile.schema_version, 2);

    const sessionXml = await readFile(
      join(home, '.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-session.xml'),
      'utf8',
    );
    assert.equal(hasValidFailsafeSession(sessionXml), true);

    for (const rel of [
      '.config/xfce4/panel/launcher-2/chromium.desktop',
      '.config/xfce4/panel/launcher-3/thunar.desktop',
      '.config/xfce4/panel/launcher-4/terminal.desktop',
    ]) {
      const info = await stat(join(home, rel));
      assert.equal(info.mode & 0o111, 0o111, `${rel} must be executable`);
    }

    // Subsequent boots preserve user customizations once marker is at schema v2.
    const panelPath = join(home, '.config/xfce4/xfconf/xfce-perchannel-xml/xfce4-panel.xml');
    const customPanel = (await readFile(panelPath, 'utf8')) + '\n<!-- user customized -->\n';
    await writeFile(panelPath, customPanel, 'utf8');

    const second = await ensureScreenProfile({ homeDir: home, owner: null });
    assert.equal(second.applied, false);
    assert.equal(second.reason, 'already_configured');
    assert.equal(await readFile(panelPath, 'utf8'), customPanel);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('existing v1 persistent volume repairs broken xfce4-session.xml without losing user customizations', async () => {
  const home = await mkdtemp(join(tmpdir(), 'puppyone-screen-migrate-'));
  try {
    const markerDir = join(home, '.config/puppyone');
    const xfconfDir = join(home, '.config/xfce4/xfconf/xfce-perchannel-xml');
    await mkdir(markerDir, { recursive: true });
    await mkdir(xfconfDir, { recursive: true });

    // Simulate a persistent /data/home stamped by legacy v1 desktop-supervisor.
    await writeFile(
      join(markerDir, 'desktop-profile.json'),
      JSON.stringify({ id: 'puppyone-dark-xfce', schema_version: 1 }, null, 2) + '\n',
    );
    const customPanel = '<?xml version="1.0"?><channel name="xfce4-panel"><!-- custom user panel --></channel>\n';
    await writeFile(join(xfconfDir, 'xfce4-panel.xml'), customPanel);
    await writeFile(join(xfconfDir, 'xfce4-session.xml'), BROKEN_V1_SESSION_XML);

    const migrated = await ensureScreenProfile({ homeDir: home, owner: null });
    assert.equal(migrated.applied, true);
    assert.equal(migrated.migrated, true);
    assert.deepEqual(migrated.repaired, ['xfce4-session.xml']);

    // Session config is healed with Failsafe; user panel stays intact.
    const repairedSession = await readFile(join(xfconfDir, 'xfce4-session.xml'), 'utf8');
    assert.equal(hasValidFailsafeSession(repairedSession), true);
    assert.equal(await readFile(join(xfconfDir, 'xfce4-panel.xml'), 'utf8'), customPanel);

    const screenMarker = JSON.parse(await readFile(join(markerDir, 'screen-profile.json'), 'utf8'));
    assert.equal(screenMarker.schema_version, 2);
    const legacyMarker = JSON.parse(await readFile(join(markerDir, 'desktop-profile.json'), 'utf8'));
    assert.equal(legacyMarker.schema_version, 2);

    // Next boot takes the fast path without modifying anything.
    const next = await ensureScreenProfile({ homeDir: home, owner: null });
    assert.equal(next.applied, false);
    assert.equal(next.reason, 'already_configured');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('runtime manifest hashes screen assets and excludes screen/tests', async () => {
  const workerDir = new URL('../..', import.meta.url).pathname;
  const manifestPath = join(workerDir, 'runtime-manifest.json');
  const hadOriginal = await readFile(manifestPath, 'utf8').catch(() => null);
  try {
    execFileSync(process.execPath, ['write-runtime-manifest.mjs'], {
      cwd: workerDir,
      env: { ...process.env, PUPPYONE_SANDBOX_PROFILE: 'base' },
    });
    const baseManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(baseManifest.profile, 'base');
    assert.ok(baseManifest.capabilities.includes('screen_stream'));

    execFileSync(process.execPath, ['write-runtime-manifest.mjs'], {
      cwd: workerDir,
      env: { ...process.env, PUPPYONE_SANDBOX_PROFILE: 'desktop' },
    });
    const desktopManifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(desktopManifest.profile, 'desktop');
    assert.ok(desktopManifest.capabilities.includes('screen_stream'));
    assert.notEqual(desktopManifest.build_id, baseManifest.build_id);
  } finally {
    if (hadOriginal !== null) {
      await writeFile(manifestPath, hadOriginal, 'utf8');
    } else {
      await rm(manifestPath, { force: true });
    }
  }
});

test('boot entrypoints (sprites-init.mjs, desktop-relay.mjs, screen/relay.mjs) pass syntax check and wire screen/', async () => {
  const workerDir = join(DEFAULT_SCREEN_ASSETS, '../..');
  const checks = [
    ['sprites-init.mjs', /from '\.\/screen\/supervisor\.mjs'/],
    ['desktop-relay.mjs', /import '\.\/screen\/relay\.mjs'/],
    ['desktop-signal-relay.mjs', /import '\.\/screen\/signal-relay\.mjs'/],
    ['screen/relay.mjs', /from '\.\/supervisor\.mjs'/],
    ['screen/signal-relay.mjs', /from '\.\/supervisor\.mjs'/],
  ];
  for (const [entry, expectedImport] of checks) {
    const entryPath = join(workerDir, entry);
    execFileSync(process.execPath, ['--check', entryPath], { cwd: workerDir });
    const src = await readFile(entryPath, 'utf8');
    assert.match(src, expectedImport);
    assert.doesNotMatch(src, /desktop-supervisor\.mjs/);
  }
});

test('Dockerfile keeps BYO Agent CLIs on-demand instead of pre-installing them into base image', async () => {
  const dockerfile = await readFile(join(DEFAULT_SCREEN_ASSETS, '../../Dockerfile'), 'utf8');
  assert.doesNotMatch(dockerfile, /@anthropic-ai\/claude-code/);
  assert.doesNotMatch(dockerfile, /@openai\/codex/);
  assert.doesNotMatch(dockerfile, /\bopencode-ai\b/);
  assert.doesNotMatch(dockerfile, /fonts-noto-cjk/);
});

test('screenRuntimeEnv, computer-use SKILL seeding, puppyone-desktop, and signal-relay fallback work cleanly', async () => {
  assert.equal(DESKTOP_DISPLAY, ':1');
  assert.equal(DESKTOP_GEOMETRY, '1024x768');
  assert.match(COMPUTER_USE_PROMPT, /DISPLAY=:1/);
  assert.match(COMPUTER_USE_PROMPT, /cua-driver/);
  assert.match(COMPUTER_USE_PROMPT, /puppyone-desktop/);

  const absent = { vncSocket: '/nonexistent/vnc.sock', x11Socket: '/nonexistent/X1' };
  assert.equal(screenAvailable({}, absent), false);
  assert.deepEqual(screenRuntimeEnv({}, absent), {});
  const active = screenRuntimeEnv({ PUPPYONE_SANDBOX_FEATURES: 'desktop,screen_stream' }, absent);
  assert.equal(active.DISPLAY, ':1');
  assert.equal(active.PUPPYONE_DESKTOP, '1');
  assert.equal(active.PUPPYONE_CUA_SOCKET, '/run/puppyone-desktop/cua-driver.sock');
  assert.equal(active.CUA_DRIVER_TELEMETRY, '0');
  assert.equal(active.DO_NOT_TRACK, '1');
  assert.equal('DBUS_SESSION_BUS_ADDRESS' in active, false);

  const home = await mkdtemp(join(tmpdir(), 'puppyone-screen-skill-'));
  try {
    await ensureScreenProfile({ homeDir: home, owner: null });
    for (const rel of [
      '.agents/skills/computer-use/SKILL.md',
      '.claude/skills/computer-use/SKILL.md',
    ]) {
      const text = await readFile(join(home, rel), 'utf8');
      assert.match(text, /cua-driver/);
      assert.match(text, /puppyone-desktop screenshot/);
    }
    const cuaConfig = JSON.parse(await readFile(join(home, '.cua-driver/config.json'), 'utf8'));
    assert.equal(cuaConfig.telemetry_enabled, false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }

  const workerDir = join(DEFAULT_SCREEN_ASSETS, '../..');
  const out = execFileSync(process.execPath, ['desktop-signal-relay.mjs'], {
    cwd: workerDir,
    encoding: 'utf8',
  }).trim();
  const parsed = JSON.parse(out);
  assert.equal(parsed.type, 'error');
  assert.equal(parsed.code, 'streamer_unavailable');
});


