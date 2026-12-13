/** Cloud Computer Screen profile seeding, validation, and lossless migration.
 *
 * First boot seeds PuppyOne's dark minimal XFCE4 defaults into `homeDir/.config`
 * so the virtual display starts without setup wizards. Existing persistent
 * volumes (including legacy v1 `desktop-profile.json` markers whose
 * `xfce4-session.xml` lacked the Failsafe section) are repaired in place
 * without overwriting user-customized panel, wallpaper, or theme files.
 */
import { access, chmod, chown, copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWindows } from '../platform/index.mjs';

export const DEFAULT_SCREEN_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SCREEN_ASSETS = join(DEFAULT_SCREEN_DIR, 'assets');

const SESSION_REL_PATH = join('xfce4', 'xfconf', 'xfce-perchannel-xml', 'xfce4-session.xml');
const PANEL_REL_PATH = join('xfce4', 'xfconf', 'xfce-perchannel-xml', 'xfce4-panel.xml');

export const REQUIRED_FAILSAFE_CLIENTS = [
  'xfwm4',
  'xfsettingsd',
  'xfce4-panel',
  'Thunar',
  'xfdesktop',
];

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function ensureDir(path, owner) {
  await mkdir(path, { recursive: true });
  if (owner && !isWindows) await chown(path, owner.uid, owner.gid);
}

async function copyTree(source, target, owner) {
  await ensureDir(target, owner);
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) {
      await copyTree(from, to, owner);
    } else if (entry.isFile()) {
      await copyFile(from, to);
      if (entry.name.endsWith('.desktop')) {
        await chmod(to, 0o755);
      }
      if (owner) await chown(to, owner.uid, owner.gid);
    }
  }
}

async function readJsonIfPresent(path) {
  if (!(await exists(path))) return null;
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Verify that `xfce4-session.xml` defines a valid XFCE Failsafe session so
 * `startxfce4` never aborts with "Unable to load a failsafe session". */
export function hasValidFailsafeSession(xml) {
  if (typeof xml !== 'string') return false;
  if (!/<property\s+name="FailsafeSessionName"\s+type="string"\s+value="Failsafe"\s*\/>/.test(xml)) {
    return false;
  }
  if (!/<property\s+name="sessions"\s+type="empty">/.test(xml)) return false;
  if (!/<property\s+name="Failsafe"\s+type="empty">/.test(xml)) return false;
  if (!/<property\s+name="IsFailsafe"\s+type="bool"\s+value="true"\s*\/>/.test(xml)) return false;
  return REQUIRED_FAILSAFE_CLIENTS.every(client =>
    new RegExp(`<value\\s+type="string"\\s+value="${client}"\\s*/>`).test(xml),
  );
}

async function writeProfileMarkers(markerDir, profile, owner, hadLegacyMarker) {
  await ensureDir(markerDir, owner);
  const payload = JSON.stringify({
    id: profile.id,
    schema_version: profile.schema_version,
    applied_at: new Date().toISOString(),
  }, null, 2) + '\n';

  const screenMarker = join(markerDir, 'screen-profile.json');
  await writeFile(screenMarker, payload);
  if (owner) await chown(screenMarker, owner.uid, owner.gid);

  // Keep legacy marker aligned on upgraded volumes so older tools agree.
  if (hadLegacyMarker) {
    const legacyMarker = join(markerDir, 'desktop-profile.json');
    await writeFile(legacyMarker, payload);
    if (owner) await chown(legacyMarker, owner.uid, owner.gid);
  }
}

async function ensureComputerUseSkills(homeDir, assetsDir, owner) {
  const skillFile = isWindows ? 'SKILL.windows.md' : 'SKILL.md';
  const skillSrc = join(assetsDir, 'skills', 'computer-use', skillFile);
  if (!(await exists(skillSrc))) return;
  for (const rel of [
    join('.agents', 'skills', 'computer-use', 'SKILL.md'),
    join('.claude', 'skills', 'computer-use', 'SKILL.md'),
  ]) {
    const dest = join(homeDir, rel);
    if (await exists(dest)) continue;
    const dir = dirname(dest);
    await mkdir(dir, { recursive: true });
    await copyFile(skillSrc, dest);
    if (owner && !isWindows) {
      let cur = dir;
      while (cur.startsWith(homeDir) && cur !== homeDir) {
        await chown(cur, owner.uid, owner.gid);
        cur = dirname(cur);
      }
      await chown(dest, owner.uid, owner.gid);
    }
  }
}

async function ensureCuaDriverConfig(homeDir, owner) {
  const dir = join(homeDir, '.cua-driver');
  const configPath = join(dir, 'config.json');
  if (await exists(configPath)) return;
  await ensureDir(dir, owner);
  await writeFile(configPath, JSON.stringify({ telemetry_enabled: false }, null, 2) + '\n');
  if (owner && !isWindows) await chown(configPath, owner.uid, owner.gid);
}

export async function ensureScreenProfile({
  homeDir = isWindows ? (process.env.PUPPYONE_AGENT_HOME || 'C:\\ProgramData\\PuppyOne\\homes\\agent') : '/home/node',
  screenDir = DEFAULT_SCREEN_DIR,
  assetsDir = join(screenDir, 'assets'),
  owner = isWindows ? null : { uid: 1000, gid: 1000 },
} = {}) {
  const profileFile = join(screenDir, 'profile.json');
  if (!(await exists(profileFile))) {
    return { applied: false, reason: 'no_template' };
  }
  const profile = JSON.parse(await readFile(profileFile, 'utf8'));
  const configDir = join(homeDir, '.config');
  const markerDir = join(configDir, 'puppyone');
  const screenMarkerPath = join(markerDir, 'screen-profile.json');
  const legacyMarkerPath = join(markerDir, 'desktop-profile.json');

  await ensureComputerUseSkills(homeDir, assetsDir, owner);
  await ensureCuaDriverConfig(homeDir, owner);

  if (isWindows) {
    const existingWin = await readJsonIfPresent(screenMarkerPath);
    if (existingWin && existingWin.id === profile.id && existingWin.schema_version === profile.schema_version) {
      return { applied: false, reason: 'already_configured', profile };
    }
    await writeProfileMarkers(markerDir, profile, null, false);
    return { applied: true, migrated: false, repaired: [], profile };
  }

  const panelConfig = join(configDir, PANEL_REL_PATH);
  const sessionConfig = join(configDir, SESSION_REL_PATH);
  const templateSessionConfig = join(assetsDir, SESSION_REL_PATH);

  const screenMarker = await readJsonIfPresent(screenMarkerPath);
  const legacyMarker = await readJsonIfPresent(legacyMarkerPath);
  const existing = screenMarker || legacyMarker;
  const hadLegacyMarker = legacyMarker !== null;

  const hasPanel = await exists(panelConfig);
  const sessionXml = (await exists(sessionConfig)) ? await readFile(sessionConfig, 'utf8') : null;
  const sessionValid = hasValidFailsafeSession(sessionXml);

  // Fast path: already at current schema version and Failsafe session is intact.
  if (
    existing &&
    hasPanel &&
    sessionValid &&
    existing.id === profile.id &&
    existing.schema_version === profile.schema_version
  ) {
    return { applied: false, reason: 'already_configured', profile };
  }

  // Lossless migration / self-healing path for existing persistent volumes:
  // repair only the broken/missing xfce4-session.xml while keeping user-customized
  // panel, desktop wallpaper, window manager, and theme files untouched.
  if (existing && hasPanel && existing.id === profile.id) {
    const repaired = [];
    if (!sessionValid && (await exists(templateSessionConfig))) {
      await ensureDir(dirname(sessionConfig), owner);
      await copyFile(templateSessionConfig, sessionConfig);
      if (owner) await chown(sessionConfig, owner.uid, owner.gid);
      repaired.push('xfce4-session.xml');
    }
    await writeProfileMarkers(markerDir, profile, owner, hadLegacyMarker);
    return { applied: true, migrated: true, repaired, profile };
  }

  // First boot seeding on a fresh home directory.
  await ensureDir(configDir, owner);
  for (const subdir of ['gtk-3.0', 'xfce4']) {
    const src = join(assetsDir, subdir);
    if (await exists(src)) {
      await copyTree(src, join(configDir, subdir), owner);
    }
  }
  await writeProfileMarkers(markerDir, profile, owner, hadLegacyMarker);
  return { applied: true, migrated: false, repaired: [], profile };
}
