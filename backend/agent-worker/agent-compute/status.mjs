/**
 * Catalog loader, UID 1000 environment resolution, version receipts, and
 * CLI-authoritative auth status probing for Personal Agent VMs.
 */

import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { access, chown, constants as fsConstants, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ROOT } from '../git.mjs';
import { screenRuntimeEnv } from '../screen/supervisor.mjs';
import { probeLiveModels } from './models.mjs';

export const execFileAsync = promisify(execFile);

export const AGENT_UID = 1000;
export const AGENT_GID = 1000;
export const DEFAULT_AGENT_HOME = '/home/node';
export const SYSTEM_AGENTS_BIN = '/opt/puppyone/agents/bin';
export const AUTH_PROBE_TIMEOUT_MS = 10_000;
export const AUTH_STATES = Object.freeze([
  'not_installed',
  'needs_auth',
  'logged_in',
  'expired',
  'unknown',
]);

const CATALOG_PATH = new URL('./catalog.json', import.meta.url);

export function loadAgentCatalog(catalogPath = CATALOG_PATH) {
  const raw = JSON.parse(readFileSync(catalogPath, 'utf8'));
  const entries = raw?.agents && typeof raw.agents === 'object' ? raw.agents : {};
  const frozen = {};
  for (const [id, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== 'object') continue;
    const pkg = String(entry.package || '').trim();
    const version = String(entry.version || '').trim();
    const integrity = String(entry.integrity || '').trim();
    const binary = String(entry.binary || '').trim();
    if (!pkg || !version || !integrity || !binary) {
      throw new Error(`Invalid agent-compute catalog entry for ${id}`);
    }
    const loginArgs = Object.freeze([...(entry.loginArgs || [])]);
    const deviceLoginArgs = Array.isArray(entry.deviceLoginArgs)
      ? Object.freeze([...entry.deviceLoginArgs])
      : null;
    frozen[id] = Object.freeze({
      id,
      name: String(entry.name || id),
      tier: Number(entry.tier || 1),
      package: pkg,
      npmPackage: pkg,
      version,
      integrity,
      binary,
      credentialPaths: Object.freeze([...(entry.credentialPaths || [])]),
      authMethods: Object.freeze([...(entry.authMethods || ['loopback'])]),
      statusCommand: Object.freeze([...(entry.statusCommand || [])]),
      loginArgs,
      authArgs: loginArgs,
      ...(deviceLoginArgs ? { deviceLoginArgs, deviceAuthArgs: deviceLoginArgs } : {}),
      logoutArgs: Object.freeze([...(entry.logoutArgs || [])]),
      modes: Object.freeze([...(entry.modes || ['agent'])]),
    });
  }
  return Object.freeze(frozen);
}

export const AGENT_CATALOG = loadAgentCatalog();

export function isRoot() {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

export function childIdentity() {
  return isRoot() ? { uid: AGENT_UID, gid: AGENT_GID } : {};
}

export function resolveAgentEnv(baseEnv = process.env, homeDir) {
  const resolvedHome =
    homeDir ||
    (isRoot() || !baseEnv.HOME || baseEnv.HOME === '/root'
      ? DEFAULT_AGENT_HOME
      : baseEnv.HOME);
  const localBin = path.join(resolvedHome, '.local', 'bin');
  const existingPath = baseEnv.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  const pathParts = [localBin, SYSTEM_AGENTS_BIN, ...existingPath.split(':').filter(Boolean)];
  const dedupedPath = [...new Set(pathParts)].join(':');
  const cacheRoot = path.join(resolvedHome, '.cache');
  const desktopEnv = screenRuntimeEnv(baseEnv);
  return {
    ...baseEnv,
    ...desktopEnv,
    ...(isRoot() ? { USER: 'node', LOGNAME: 'node' } : {}),
    HOME: resolvedHome,
    PATH: dedupedPath,
    XDG_CACHE_HOME: cacheRoot,
    npm_config_cache: path.join(cacheRoot, 'npm'),
    PIP_CACHE_DIR: path.join(cacheRoot, 'pip'),
    UV_CACHE_DIR: path.join(cacheRoot, 'uv'),
    CARGO_TARGET_DIR: baseEnv.CARGO_TARGET_DIR || '/tmp/cargo-target',
    BROWSER: 'true',
    DBUS_SESSION_BUS_ADDRESS: '',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: baseEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC || '1',
  };
}

export async function ensureAgentOwnedDir(dirPath) {
  await mkdir(dirPath, { recursive: true });
  if (isRoot()) {
    await chown(dirPath, AGENT_UID, AGENT_GID).catch(() => {});
  }
}

export function agentReceiptPath(homeDir, agentId) {
  return path.join(homeDir, '.local', 'share', 'puppyone', 'agents', `${agentId}.json`);
}

export async function readInstalledReceipt(homeDir, agentId) {
  try {
    const raw = await readFile(agentReceiptPath(homeDir, agentId), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const version =
      typeof parsed.version === 'string' && parsed.version.trim()
        ? parsed.version.trim()
        : null;
    return version ? { ...parsed, version } : null;
  } catch {
    return null;
  }
}

export async function writeInstalledReceipt(homeDir, spec) {
  const receiptPath = agentReceiptPath(homeDir, spec.id);
  await ensureAgentOwnedDir(path.join(homeDir, '.local', 'share'));
  await ensureAgentOwnedDir(path.join(homeDir, '.local', 'share', 'puppyone'));
  await ensureAgentOwnedDir(path.dirname(receiptPath));
  const payload = {
    id: spec.id,
    package: spec.package,
    version: spec.version,
    integrity: spec.integrity,
    installed_at: new Date().toISOString(),
  };
  await writeFile(receiptPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o644 });
  if (isRoot()) {
    await chown(receiptPath, AGENT_UID, AGENT_GID).catch(() => {});
  }
}

export function extractSemver(rawVersion) {
  if (typeof rawVersion !== 'string') return null;
  const match = rawVersion.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return match ? match[1] : null;
}

async function isExecutable(filePath) {
  try {
    await access(filePath, fsConstants.X_OK);
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

export async function findBinary(binaryName, env = resolveAgentEnv()) {
  const dirs = (env.PATH || '').split(':').filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, binaryName);
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function stripAnsi(text) {
  return String(text || '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
}

export function sanitizeAuthDiagnostic(text) {
  const cleaned = stripAnsi(text)
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g, '[REDACTED_KEY]')
    .replace(/(?:access_token|refresh_token|id_token|api_key)["'=: ]+[^\s"'&,;}]+/gi, '[REDACTED_SECRET]');
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^WARNING:\s*proceeding/i.test(line));
  return lines.slice(-4).join(' | ').slice(0, 320);
}

function decodeJwtPayloadBestEffort(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const json = Buffer.from(normalized + pad, 'base64').toString('utf8');
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function formatAccountSummary({ email = null, plan = null, authMethod = null } = {}) {
  const cleanEmail = typeof email === 'string' && email.trim() ? email.trim().slice(0, 160) : null;
  const cleanPlan = typeof plan === 'string' && plan.trim() ? plan.trim().slice(0, 64) : null;
  const cleanMethod =
    typeof authMethod === 'string' && authMethod.trim() ? authMethod.trim().slice(0, 64) : null;
  if (!cleanEmail && !cleanPlan && !cleanMethod) return null;
  let label = cleanEmail || cleanMethod || 'Signed in';
  if (cleanPlan) {
    const titledPlan = cleanPlan.charAt(0).toUpperCase() + cleanPlan.slice(1);
    label = cleanEmail ? `${cleanEmail} (${titledPlan})` : `${label} (${titledPlan})`;
  }
  return {
    label,
    ...(cleanEmail ? { email: cleanEmail } : {}),
    ...(cleanPlan ? { plan: cleanPlan } : {}),
    ...(cleanMethod ? { auth_method: cleanMethod } : {}),
  };
}

export async function runCliProbeQuick(
  binaryPath,
  args,
  env,
  execImpl,
  timeoutMs = AUTH_PROBE_TIMEOUT_MS,
) {
  if (!binaryPath) return null;
  if (execImpl && execImpl !== execFileAsync) {
    try {
      const res = await execImpl(binaryPath, args, {
        env,
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        ...childIdentity(),
      });
      return { exitCode: 0, stdout: String(res?.stdout || ''), stderr: String(res?.stderr || '') };
    } catch (err) {
      if (
        err?.killed ||
        err?.signal === 'SIGTERM' ||
        err?.signal === 'SIGKILL' ||
        err?.code === 'ETIMEDOUT' ||
        err?.code === 'ENOENT' ||
        err?.name === 'TimeoutError' ||
        /timed?\s*out/i.test(String(err?.message || ''))
      ) {
        return null;
      }
      return {
        exitCode: typeof err?.code === 'number' ? err.code : 1,
        stdout: String(err?.stdout || ''),
        stderr: String(err?.stderr || ''),
      };
    }
  }
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child && child.exitCode === null) {
        try { child.kill('SIGTERM'); } catch {}
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      child = nodeSpawn(binaryPath, args, {
        cwd: existsSync(ROOT) ? ROOT : env.HOME || os.tmpdir(),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...childIdentity(),
      });
    } catch {
      finish(null);
      return;
    }
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 64 * 1024) stdout += String(chunk || '');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 64 * 1024) stderr += String(chunk || '');
    });
    child.on('error', () => finish(null));
    child.on('close', (exitCode) => finish({ exitCode: exitCode ?? 1, stdout, stderr }));
  });
}

async function readCodexFileAccount(homeDir) {
  const authPath = path.join(homeDir, '.codex', 'auth.json');
  try {
    const raw = await readFile(authPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { hasFile: true, valid: false, account: null };
    const authMode = typeof parsed.auth_mode === 'string' ? parsed.auth_mode : null;
    const hasApiKey = typeof parsed.OPENAI_API_KEY === 'string' && parsed.OPENAI_API_KEY.trim().length > 0;
    const tokens = parsed.tokens && typeof parsed.tokens === 'object' ? parsed.tokens : null;
    const hasTokens = Boolean(
      tokens &&
        ((typeof tokens.access_token === 'string' && tokens.access_token.trim().length > 0) ||
          (typeof tokens.refresh_token === 'string' && tokens.refresh_token.trim().length > 0) ||
          (typeof tokens.id_token === 'string' && tokens.id_token.trim().length > 0)),
    );
    const hasGenericKeys = Object.keys(parsed).length > 0;
    const payload = decodeJwtPayloadBestEffort(tokens?.id_token);
    const authClaims =
      payload && typeof payload['https://api.openai.com/auth'] === 'object'
        ? payload['https://api.openai.com/auth']
        : null;
    const email = payload?.email || null;
    const plan = authClaims?.chatgpt_plan_type || null;
    const authMethod = authMode || (hasTokens ? 'chatgpt' : hasApiKey ? 'api_key' : null);
    return {
      hasFile: true,
      valid: hasTokens || hasApiKey || hasGenericKeys,
      account: formatAccountSummary({ email, plan, authMethod }),
    };
  } catch {
    return { hasFile: false, valid: false, account: null };
  }
}

export async function readPiConfiguredProviders(homeDir) {
  const authPath = path.join(homeDir, '.pi', 'agent', 'auth.json');
  try {
    const raw = await readFile(authPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    return Object.keys(parsed)
      .filter((key) => /^[a-z0-9._-]{1,64}$/i.test(key))
      .slice(0, 8);
  } catch {
    return [];
  }
}

export async function inspectAuthDetails(
  spec,
  homeDir,
  installed,
  {
    binaryPath = null,
    env = null,
    execImpl = execFileAsync,
    probeTimeoutMs = AUTH_PROBE_TIMEOUT_MS,
  } = {},
) {
  if (!installed) return { authState: 'not_installed', account: null };
  if (!binaryPath || !env) return { authState: 'unknown', account: null };

  let hasCredentialFile = false;
  for (const rel of spec.credentialPaths || []) {
    const full = path.join(homeDir, rel);
    try {
      const info = await stat(full);
      if (info.isFile() && info.size > 2) {
        hasCredentialFile = true;
        break;
      }
    } catch {
      // missing credential file
    }
  }

  if (spec.id === 'claude') {
    const statusArgs = spec.statusCommand || ['auth', 'status', '--json'];
    const probe = await runCliProbeQuick(binaryPath, statusArgs, env, execImpl, probeTimeoutMs);
    if (!probe) return { authState: 'unknown', account: null };
    const trimmed = stripAnsi(probe.stdout).trim();
    if (!trimmed.startsWith('{')) return { authState: 'unknown', account: null };
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed.loggedIn === 'boolean') {
        if (parsed.loggedIn) {
          return {
            authState: 'logged_in',
            account: formatAccountSummary({
              email: parsed.email || null,
              plan: parsed.subscriptionType || parsed.orgName || null,
              authMethod: parsed.authMethod || 'claudeai',
            }),
          };
        }
        return {
          authState: hasCredentialFile ? 'expired' : 'needs_auth',
          account: null,
        };
      }
    } catch {
      return { authState: 'unknown', account: null };
    }
    return { authState: 'unknown', account: null };
  }

  if (spec.id === 'codex') {
    const statusArgs = spec.statusCommand || ['login', 'status'];
    const probe = await runCliProbeQuick(binaryPath, statusArgs, env, execImpl, probeTimeoutMs);
    if (!probe) return { authState: 'unknown', account: null };
    const combined = stripAnsi(`${probe.stdout}\n${probe.stderr}`);
    if (/\bNot logged in\b/i.test(combined)) {
      return { authState: hasCredentialFile ? 'expired' : 'needs_auth', account: null };
    }
    if (/\bLogged in\b/i.test(combined)) {
      const fileInfo = await readCodexFileAccount(homeDir);
      const methodFromStatus = /ChatGPT/i.test(combined)
        ? 'chatgpt'
        : /API key/i.test(combined)
          ? 'api_key'
          : null;
      return {
        authState: 'logged_in',
        account:
          fileInfo.account ||
          formatAccountSummary({ authMethod: methodFromStatus || 'chatgpt' }),
      };
    }
    return { authState: 'unknown', account: null };
  }

  if (spec.id === 'opencode') {
    const statusArgs = spec.statusCommand || ['auth', 'list'];
    const probe = await runCliProbeQuick(binaryPath, statusArgs, env, execImpl, probeTimeoutMs);
    if (!probe) return { authState: 'unknown', account: null };
    const combined = stripAnsi(`${probe.stdout}\n${probe.stderr}`);
    const match = combined.match(/\b(\d+)\s+credentials?\b/i);
    if (!match) return { authState: 'unknown', account: null };
    const count = Number(match[1]);
    if (count > 0 && probe.exitCode === 0) {
      return { authState: 'logged_in', account: null };
    }
    if (count === 0) {
      return { authState: hasCredentialFile ? 'expired' : 'needs_auth', account: null };
    }
    return { authState: 'unknown', account: null };
  }

  if (spec.id === 'pi') {
    const providers = await readPiConfiguredProviders(homeDir);
    const targets = providers.length > 0 ? providers : ['anthropic'];
    const baseArgs = spec.statusCommand || ['auth', 'check', '--json', '--no-refresh'];
    let sawDefinitiveNotReady = false;
    let sawUnknown = false;
    for (const provider of targets) {
      const probe = await runCliProbeQuick(
        binaryPath,
        [...baseArgs, '--provider', provider],
        env,
        execImpl,
        probeTimeoutMs,
      );
      if (!probe) {
        sawUnknown = true;
        continue;
      }
      const trimmed = stripAnsi(probe.stdout).trim();
      if (!trimmed.startsWith('{')) {
        sawUnknown = true;
        continue;
      }
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed?.status === 'ready') {
          return {
            authState: 'logged_in',
            account: formatAccountSummary({
              authMethod: parsed.authType || parsed.provider || 'pi',
            }),
          };
        }
        if (parsed?.status === 'not_ready' || parsed?.status === 'invalid') {
          sawDefinitiveNotReady = true;
        } else {
          sawUnknown = true;
        }
      } catch {
        sawUnknown = true;
      }
    }
    if (sawDefinitiveNotReady && !sawUnknown) {
      return { authState: hasCredentialFile ? 'expired' : 'needs_auth', account: null };
    }
    return { authState: 'unknown', account: null };
  }

  return { authState: 'unknown', account: null };
}

export async function detectAuthState(spec, homeDir, installed, opts = {}) {
  const { authState } = await inspectAuthDetails(spec, homeDir, installed, opts);
  return authState;
}

async function readVersion(binaryPath, env, execImpl = execFileAsync) {
  try {
    const { stdout, stderr } = await execImpl(binaryPath, ['--version'], {
      env,
      timeout: 5000,
      maxBuffer: 64 * 1024,
      ...childIdentity(),
    });
    const line = String(stdout || stderr || '').trim().split(/\r?\n/)[0] || '';
    return line.slice(0, 120) || null;
  } catch {
    return null;
  }
}

export async function discoverAgents({
  env = resolveAgentEnv(),
  execImpl = execFileAsync,
  probeTimeoutMs = AUTH_PROBE_TIMEOUT_MS,
  catalog = AGENT_CATALOG,
} = {}) {
  const homeDir = env.HOME || DEFAULT_AGENT_HOME;
  const agents = [];
  for (const spec of Object.values(catalog)) {
    const binaryPath = await findBinary(spec.binary, env);
    const installed = Boolean(binaryPath);
    const version = installed ? await readVersion(binaryPath, env, execImpl) : null;
    const receipt = installed ? await readInstalledReceipt(homeDir, spec.id) : null;
    const installedVersion = installed ? receipt?.version || extractSemver(version) || null : null;
    const wantedVersion = spec.version || null;
    const needsUpdate = Boolean(installed && wantedVersion && installedVersion !== wantedVersion);
    const { authState, account } = await inspectAuthDetails(spec, homeDir, installed, {
      binaryPath,
      env,
      execImpl,
      probeTimeoutMs,
    });
    agents.push({
      id: spec.id,
      name: spec.name,
      tier: spec.tier,
      installed,
      installable: Boolean(spec.package),
      binary_path: binaryPath,
      version,
      installed_version: installedVersion,
      wanted_version: wantedVersion,
      needs_update: needsUpdate,
      auth_state: authState,
      auth_methods: spec.authMethods || ['loopback'],
      ...(account ? { account } : {}),
    });
  }
  return { agents };
}

export async function inspectAgent(
  agentId,
  {
    env = resolveAgentEnv(),
    execImpl = execFileAsync,
    spawnImpl = nodeSpawn,
    probeTimeoutMs = AUTH_PROBE_TIMEOUT_MS,
    catalog = AGENT_CATALOG,
  } = {},
) {
  const spec = catalog[agentId];
  if (!spec) {
    throw new Error(`Unsupported agent_id: ${agentId}`);
  }
  const homeDir = env.HOME || DEFAULT_AGENT_HOME;
  const binaryPath = await findBinary(spec.binary, env);
  const installed = Boolean(binaryPath);
  const version = installed ? await readVersion(binaryPath, env, execImpl) : null;
  const receipt = installed ? await readInstalledReceipt(homeDir, spec.id) : null;
  const installedVersion = installed ? receipt?.version || extractSemver(version) || null : null;
  const wantedVersion = spec.version || null;
  const needsUpdate = Boolean(installed && wantedVersion && installedVersion !== wantedVersion);
  const { authState, account } = await inspectAuthDetails(spec, homeDir, installed, {
    binaryPath,
    env,
    execImpl,
    probeTimeoutMs,
  });
  const models =
    installed && authState === 'logged_in'
      ? await probeLiveModels(agentId, binaryPath, { env, spawnImpl })
      : [];
  return {
    id: spec.id,
    name: spec.name,
    tier: spec.tier,
    installed,
    installable: Boolean(spec.package),
    binary_path: binaryPath,
    version,
    installed_version: installedVersion,
    wanted_version: wantedVersion,
    needs_update: needsUpdate,
    auth_state: authState,
    auth_methods: spec.authMethods || ['loopback'],
    ...(account ? { account } : {}),
    models,
    modes: spec.modes,
  };
}
