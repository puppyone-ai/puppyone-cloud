/**
 * Personal BYO Agent Host running inside an isolated per-user Agent VM.
 *
 * Security invariants:
 * - Never persists or returns raw OAuth tokens / API keys over the control channel.
 * - All user CLI processes run as UID 1000 with HOME=/home/node (persistent per-user NVMe).
 * - Loopback OAuth callback replay strictly validates `127.0.0.1:<expected_port>` to prevent SSRF.
 * - Package installs accept only allowlisted catalog entries (zero arbitrary shell execution).
 * - Agent working directories are confined strictly to `/workspace/repo`.
 */

import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { access, chmod, chown, constants as fsConstants, mkdir, readdir, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ROOT } from './git.mjs';
import { COMPUTER_USE_PROMPT, ensureScreenRunning, screenRuntimeEnv } from './screen/supervisor.mjs';

const execFileAsync = promisify(execFile);

export const AGENT_UID = 1000;
export const AGENT_GID = 1000;
export const DEFAULT_AGENT_HOME = '/home/node';
export const SYSTEM_AGENTS_BIN = '/opt/puppyone/agents/bin';
export const DEFAULT_AUTH_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_RUN_TIMEOUT_MS = 30 * 60 * 1000;
export const AUTH_PROBE_TIMEOUT_MS = 10_000;
export const AUTH_STATES = Object.freeze([
  'not_installed',
  'needs_auth',
  'logged_in',
  'expired',
  'unknown',
]);

const CATALOG_PATH = new URL('./agent-compute/catalog.json', import.meta.url);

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

async function writeInstalledReceipt(homeDir, spec) {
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

export function computeSha512Integrity(buffer) {
  return `sha512-${createHash('sha512').update(buffer).digest('base64')}`;
}

export function verifyTarballIntegrity(buffer, expectedIntegrity) {
  const actual = computeSha512Integrity(buffer);
  if (typeof expectedIntegrity !== 'string' || !expectedIntegrity.trim().startsWith('sha512-')) {
    return { ok: false, actual };
  }
  const actualBuf = Buffer.from(actual, 'utf8');
  const expectedBuf = Buffer.from(expectedIntegrity.trim(), 'utf8');
  const ok = actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
  return { ok, actual };
}

const pendingAuthSessions = new Map();
const activeRuns = new Map();

function isRoot() {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function childIdentity() {
  return isRoot() ? { uid: AGENT_UID, gid: AGENT_GID } : {};
}

export function resolveAgentEnv(baseEnv = process.env, homeDir) {
  // workbench-lifecycle.mjs runs as root over SSH, where sshd sets HOME=/root.
  // Never leak /root to UID 1000 CLI processes: always resolve to /home/node
  // unless a non-root caller explicitly supplied another home directory.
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
    // Keep CLIs headless and file-backed inside the MicroVM (no desktop DBus keyring).
    BROWSER: 'true',
    DBUS_SESSION_BUS_ADDRESS: '',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: baseEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC || '1',
  };
}

async function ensureAgentOwnedDir(dirPath) {
  await mkdir(dirPath, { recursive: true });
  if (isRoot()) {
    await chown(dirPath, AGENT_UID, AGENT_GID).catch(() => {});
  }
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

function sanitizeAuthDiagnostic(text) {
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

async function runCliProbeQuick(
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

async function readPiConfiguredProviders(homeDir) {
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

  // Credential files ONLY distinguish `expired` from `needs_auth` when the CLI
  // itself reports not logged in. They NEVER grant `logged_in` on their own.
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

async function detectAuthState(spec, homeDir, installed, opts = {}) {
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
  const homeDir = env.HOME || '/home/node';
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

function normalizeLiveModelList(rawModels) {
  if (!Array.isArray(rawModels)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of rawModels) {
    if (!entry || typeof entry !== 'object' || entry.hidden === true) continue;
    const id = String(entry.model || entry.id || entry.value || entry.modelId || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = String(entry.displayName || entry.name || entry.label || id).trim() || id;
    const rawEfforts =
      entry.supportedReasoningEfforts ||
      entry.supportedEffortLevels ||
      entry.variants ||
      entry.reasoning ||
      [];
    const reasoning = [];
    if (Array.isArray(rawEfforts)) {
      for (const item of rawEfforts) {
        const val = typeof item === 'string' ? item : item?.reasoningEffort;
        const normalized = String(val || '').trim().toLowerCase();
        if (normalized && !reasoning.includes(normalized)) {
          reasoning.push(normalized);
        }
      }
    }
    const rawDefault = String(
      entry.defaultReasoningEffort || entry.defaultVariant || entry.default_reasoning || '',
    )
      .trim()
      .toLowerCase();
    const defaultReasoning =
      rawDefault && (reasoning.length === 0 || reasoning.includes(rawDefault))
        ? rawDefault
        : null;
    out.push({
      id,
      label,
      reasoning,
      default_reasoning: defaultReasoning,
      is_default: Boolean(entry.isDefault || entry.is_default),
      ...(entry.providerId || entry.provider
        ? { provider_id: String(entry.providerId || entry.provider) }
        : {}),
    });
  }
  return out;
}

/**
 * Probes the live model catalog directly from the user's installed & logged-in
 * CLI binary (never fabricating hardcoded/expired model lists).
 */
export async function probeLiveModels(
  agentId,
  binaryPath,
  { env = resolveAgentEnv(), spawnImpl = nodeSpawn, timeoutMs = 12_000 } = {},
) {
  if (!binaryPath) return [];
  let args;
  let initialWrites;
  let onMessage;

  if (agentId === 'codex') {
    args = ['app-server', '--listen', 'stdio://'];
    initialWrites = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: { name: 'puppyone_agent_host', title: 'PuppyOne Agent Host', version: '2.0.0' },
          capabilities: { experimentalApi: false, requestAttestation: false },
        },
      }),
    ];
    onMessage = (msg, write, finish) => {
      if (msg.id === 1 && msg.result !== undefined) {
        write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }));
        write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'model/list',
            params: { includeHidden: false, limit: 100 },
          }),
        );
      } else if (msg.id === 2) {
        finish(normalizeLiveModelList(msg.result?.data));
      }
    };
  } else if (agentId === 'claude') {
    args = [
      '--output-format',
      'stream-json',
      '--input-format',
      'stream-json',
      '--verbose',
    ];
    initialWrites = [
      JSON.stringify({
        type: 'control_request',
        request_id: 'init-models',
        request: { subtype: 'initialize' },
      }),
    ];
    onMessage = (msg, _write, finish) => {
      if (msg.type === 'control_response' && msg.response?.request_id === 'init-models') {
        finish(normalizeLiveModelList(msg.response?.response?.models));
      }
    };
  } else if (agentId === 'opencode') {
    args = ['acp'];
    initialWrites = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: {} },
      }),
    ];
    onMessage = (msg, write, finish) => {
      if (msg.id === 1 && msg.result !== undefined) {
        write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/new',
            params: { cwd: ROOT, mcpServers: [] },
          }),
        );
      } else if (msg.id === 2) {
        const models = msg.result?.models?.availableModels || [];
        const currentId = msg.result?.models?.currentModelId;
        finish(
          normalizeLiveModelList(
            models.map((m) => ({
              ...m,
              isDefault: Boolean(currentId && (m.modelId === currentId || m.id === currentId)),
            })),
          ),
        );
      }
    };
  } else if (agentId === 'pi') {
    args = ['--mode', 'rpc', '--no-session'];
    initialWrites = [
      JSON.stringify({ id: 'models-1', type: 'get_available_models' }),
    ];
    onMessage = (msg, _write, finish) => {
      if (msg.type === 'response' && msg.id === 'models-1') {
        const raw = msg.data?.models || [];
        finish(
          normalizeLiveModelList(
            raw.map((m) => ({
              id: m.provider && m.id ? `${m.provider}/${m.id}` : m.id,
              name: m.name || m.id,
              provider: m.provider,
              reasoning: m.reasoning ? ['low', 'medium', 'high'] : [],
            })),
          ),
        );
      }
    };
  } else {
    return [];
  }

  const cwd = existsSync(ROOT) ? ROOT : env.HOME || os.tmpdir();
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    let child;
    const finish = (models) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child) {
        try {
          child.stdin?.end();
        } catch {}
        try {
          child.kill('SIGTERM');
        } catch {}
      }
      resolve(Array.isArray(models) ? models : []);
    };
    const timer = setTimeout(() => finish([]), timeoutMs);
    try {
      child = spawnImpl(binaryPath, args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
        ...childIdentity(),
      });
    } catch {
      finish([]);
      return;
    }
    const write = (line) => {
      if (settled || !child?.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(`${line}\n`);
      } catch {}
    };
    child.on('error', () => finish([]));
    child.on('close', () => finish([]));
    child.stdout?.on('data', (chunk) => {
      if (settled) return;
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        try {
          onMessage(parsed, write, finish);
        } catch {
          finish([]);
          return;
        }
      }
    });
    for (const line of initialWrites) {
      write(line);
    }
  });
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
  const homeDir = env.HOME || '/home/node';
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

export async function installAgent(
  agentId,
  { env = resolveAgentEnv(), execImpl = execFileAsync, catalog = AGENT_CATALOG } = {},
) {
  const spec = catalog[agentId];
  if (!spec || !spec.package || !spec.version || !spec.integrity) {
    throw new Error(`Agent is not installable: ${agentId}`);
  }
  const pinnedSpec = `${spec.package}@${spec.version}`;
  const homeDir = env.HOME && env.HOME !== '/root' ? env.HOME : DEFAULT_AGENT_HOME;
  const effectiveEnv = homeDir === env.HOME ? env : resolveAgentEnv(env, homeDir);
  const prefixDir = path.join(homeDir, '.local');
  const cacheRoot = path.join(homeDir, '.cache');
  const stageDir = path.join(cacheRoot, `agent-pack-${agentId}-${randomUUID()}`);
  // Create and chown target directories before dropping to UID 1000 so npm
  // never hits EACCES on root-created ~/.local or ~/.cache directories.
  await ensureAgentOwnedDir(homeDir);
  await ensureAgentOwnedDir(prefixDir);
  await ensureAgentOwnedDir(path.join(prefixDir, 'bin'));
  await ensureAgentOwnedDir(path.join(prefixDir, 'lib'));
  await ensureAgentOwnedDir(path.join(prefixDir, 'lib', 'node_modules'));
  await ensureAgentOwnedDir(cacheRoot);
  await ensureAgentOwnedDir(stageDir);
  if (effectiveEnv.npm_config_cache) {
    await ensureAgentOwnedDir(effectiveEnv.npm_config_cache);
  }
  try {
    // 1. Download the exact catalog-pinned `<package>@<version>` tarball into
    // an isolated staging directory before touching `~/.local`.
    let packStdout = '';
    try {
      const packRes = await execImpl(
        'npm',
        ['pack', pinnedSpec, '--pack-destination', stageDir, '--silent'],
        {
          env: effectiveEnv,
          timeout: 3 * 60 * 1000,
          maxBuffer: 2 * 1024 * 1024,
          ...childIdentity(),
        },
      );
      packStdout = String(packRes?.stdout || '').trim();
    } catch (err) {
      const detail = String(err?.stderr || err?.stdout || err?.message || err).trim();
      const tail = detail.split(/\r?\n/).slice(-8).join(' | ').slice(0, 360);
      throw new Error(`Failed to fetch ${pinnedSpec}: ${tail}`);
    }

    const stagedTarballs = (await readdir(stageDir)).filter((f) => f.endsWith('.tgz'));
    const reportedName = packStdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .pop();
    const tarballName =
      (reportedName && stagedTarballs.includes(path.basename(reportedName))
        ? path.basename(reportedName)
        : stagedTarballs[0]) || null;
    if (!tarballName) {
      throw new Error(`Failed to locate packed tarball for ${pinnedSpec}`);
    }
    const tarballPath = path.join(stageDir, tarballName);
    const tarballBytes = await readFile(tarballPath);
    const integrityCheck = verifyTarballIntegrity(tarballBytes, spec.integrity);
    if (!integrityCheck.ok) {
      throw new Error(
        `Integrity mismatch for ${pinnedSpec}: expected ${spec.integrity}, got ${integrityCheck.actual}`,
      );
    }

    // 2. Install strictly from the integrity-verified tarball into `~/.local`.
    // Credential directories (`~/.claude`, `~/.codex`, etc.) are never touched.
    try {
      await execImpl(
        'npm',
        ['install', '--global', '--no-audit', '--no-fund', '--prefix', prefixDir, tarballPath],
        {
          env: effectiveEnv,
          timeout: 5 * 60 * 1000,
          maxBuffer: 2 * 1024 * 1024,
          ...childIdentity(),
        },
      );
    } catch (err) {
      const detail = String(err?.stderr || err?.stdout || err?.message || err).trim();
      const tail = detail.split(/\r?\n/).slice(-8).join(' | ').slice(0, 360);
      throw new Error(`Failed to install ${pinnedSpec}: ${tail}`);
    }
    if (agentId === 'opencode') {
      // npm installs both opencode-linux-x64 and opencode-linux-x64-baseline
      // (~216 MB duplicate binary) because neither declares a libc/avx filter.
      const modulesDir = path.join(prefixDir, 'lib', 'node_modules', 'opencode-ai', 'node_modules');
      const flatDir = path.join(prefixDir, 'lib', 'node_modules');
      for (const dir of [modulesDir, flatDir]) {
        const primary = path.join(dir, 'opencode-linux-x64');
        const baseline = path.join(dir, 'opencode-linux-x64-baseline');
        const hasPrimary = await stat(primary).then(() => true).catch(() => false);
        if (hasPrimary) {
          await rm(baseline, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
    await writeInstalledReceipt(homeDir, spec);
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    if (effectiveEnv.npm_config_cache) {
      await rm(effectiveEnv.npm_config_cache, { recursive: true, force: true }).catch(() => {});
    }
  }
  return inspectAgent(agentId, { env: effectiveEnv, execImpl, catalog });
}

function extractDeviceUserCode(cleanedText, authUrl) {
  const isDeviceFlow =
    Boolean(authUrl && /\/device(?:[/?#]|$)|\/codex\/device/i.test(authUrl)) ||
    /device\s+code|one-time\s+code|enter\s+(?:this\s+)?code/i.test(cleanedText);
  if (!isDeviceFlow) return null;
  const lines = cleanedText.split(/\r?\n/).map((line) => line.trim());
  for (const line of lines) {
    if (!line || /^https?:\/\//i.test(line)) continue;
    const standalone = line.match(/^([A-Z0-9]{4,5}-[A-Z0-9]{4,5})$/);
    if (standalone) return standalone[1];
  }
  for (const line of lines) {
    if (!line || /^https?:\/\//i.test(line)) continue;
    const inline = line.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/);
    if (inline) return inline[1];
  }
  return null;
}

export function extractAuthChallenge(text) {
  const cleanedText = stripAnsi(text);
  const urls = cleanedText.match(/https:\/\/[^\s"'<>)\]]+/g) || [];
  let authUrl = null;
  let callbackPort = null;
  for (const raw of urls) {
    const cleaned = raw.replace(/[.,;]+$/, '');
    try {
      const parsed = new URL(cleaned);
      const redirect = parsed.searchParams.get('redirect_uri');
      if (redirect) {
        const redirectUrl = new URL(redirect);
        if (
          redirectUrl.protocol === 'http:' &&
          (redirectUrl.hostname === '127.0.0.1' || redirectUrl.hostname === 'localhost') &&
          redirectUrl.port
        ) {
          authUrl = cleaned;
          callbackPort = Number(redirectUrl.port);
          break;
        }
      }
      if (!authUrl && /oauth|authorize|login|auth|device/i.test(parsed.pathname + parsed.search)) {
        authUrl = cleaned;
      }
    } catch {
      // ignore malformed URL fragments
    }
  }
  if (!authUrl && urls.length > 0) {
    authUrl = urls[0].replace(/[.,;]+$/, '');
  }
  if (!callbackPort) {
    const portMatch = cleanedText.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d{2,5})/i);
    if (portMatch) callbackPort = Number(portMatch[1]);
  }
  const userCode = extractDeviceUserCode(cleanedText, authUrl);
  const validPort =
    Number.isInteger(callbackPort) && callbackPort > 0 && callbackPort <= 65535
      ? callbackPort
      : null;
  if (userCode && !validPort) {
    return {
      auth_url: authUrl,
      callback_port: null,
      user_code: userCode,
      mode: 'device_code',
    };
  }
  return {
    auth_url: authUrl,
    callback_port: validPort,
    user_code: null,
    mode: validPort ? 'loopback' : 'code_paste',
  };
}

/**
 * Best-effort Linux-only lookup for an ephemeral loopback TCP LISTEN port bound
 * by `pid` (e.g. `claude auth login`, which prints a shortened OAuth URL without
 * plaintext `redirect_uri` while listening on `127.0.0.1:<ephemeral>`).
 */
async function findPidLoopbackListenPort(pid) {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    // Collect pid plus any direct descendants (in case the binary is a thin wrapper).
    const pids = new Set([pid]);
    try {
      const taskDirs = await readdir(`/proc/${pid}/task`);
      for (const tid of taskDirs) {
        const children = await readFile(`/proc/${pid}/task/${tid}/children`, 'utf8').catch(() => '');
        for (const token of children.trim().split(/\s+/)) {
          const childPid = Number(token);
          if (Number.isInteger(childPid) && childPid > 0) pids.add(childPid);
        }
      }
    } catch {
      // ignore if task/children is unavailable
    }
    const socketInodes = new Set();
    for (const targetPid of pids) {
      const fdDir = `/proc/${targetPid}/fd`;
      let entries = [];
      try {
        entries = await readdir(fdDir);
      } catch {
        continue;
      }
      for (const entry of entries) {
        try {
          const target = await readlink(path.join(fdDir, entry));
          const match = target.match(/^socket:\[(\d+)\]$/);
          if (match) socketInodes.add(match[1]);
        } catch {
          // fd closed concurrently
        }
      }
    }
    if (socketInodes.size === 0) return null;
    const tcpTable = await readFile(`/proc/${pid}/net/tcp`, 'utf8');
    for (const line of tcpTable.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const localAddr = cols[1];
      const state = cols[3];
      const inode = cols[9];
      if (state !== '0A' || !socketInodes.has(inode)) continue;
      const [hexIp, hexPort] = localAddr.split(':');
      // 0100007F == 127.0.0.1 in little-endian /proc/net/tcp, 00000000 == 0.0.0.0
      if (hexIp !== '0100007F' && hexIp !== '00000000') continue;
      const port = Number.parseInt(hexPort, 16);
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
        return port;
      }
    }
  } catch {
    // non-Linux or process exited
  }
  return null;
}

export const DEFAULT_AUTH_SESSION_DIR = path.join(os.tmpdir(), 'puppyone-agent-auth');
export const DEFAULT_RUN_SESSION_DIR = path.join(os.tmpdir(), 'puppyone-agent-runs');
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function killPidBestEffort(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try { process.kill(-pid, 'SIGTERM'); } catch {}
  try { process.kill(pid, 'SIGTERM'); } catch {}
}

async function ensureAuthSessionDir(sessionDir) {
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });
  await chmod(sessionDir, 0o700).catch(() => {});
}

async function cleanupSessionFiles(sessionDir, sessionId) {
  if (!SESSION_ID_RE.test(String(sessionId || ''))) return;
  await rm(path.join(sessionDir, `${sessionId}.json`), { force: true }).catch(() => {});
  await rm(path.join(sessionDir, `${sessionId}.log`), { force: true }).catch(() => {});
}

async function pruneExpiredAuthSessions(now = Date.now(), sessionDir = DEFAULT_AUTH_SESSION_DIR) {
  for (const [id, entry] of pendingAuthSessions.entries()) {
    if (entry.expiresAt <= now) {
      try { entry.child?.kill('SIGTERM'); } catch {}
      killPidBestEffort(entry.pid);
      pendingAuthSessions.delete(id);
      await cleanupSessionFiles(sessionDir, id);
    }
  }
  let names = [];
  try {
    names = await readdir(sessionDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (!SESSION_ID_RE.test(id)) continue;
    try {
      const raw = await readFile(path.join(sessionDir, name), 'utf8');
      const entry = JSON.parse(raw);
      // Keep exited `device_code` sessions until polled or expired so the caller
      // can read their final `logged_in` / sanitized error outcome.
      const deadNonDevice =
        entry?.mode !== 'device_code' && entry?.pid && !isPidAlive(entry.pid);
      if (!entry || entry.expiresAt <= now || deadNonDevice) {
        killPidBestEffort(entry?.pid);
        await cleanupSessionFiles(sessionDir, id);
      }
    } catch {
      await cleanupSessionFiles(sessionDir, id);
    }
  }
}

async function waitPidExitBestEffort(pid, timeoutMs = 500) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function supersedeAgentAuthSessions(agentId, sessionDir = DEFAULT_AUTH_SESSION_DIR) {
  const killedPids = new Set();
  for (const [id, entry] of pendingAuthSessions.entries()) {
    if (entry.agentId === agentId) {
      try { entry.child?.kill('SIGTERM'); } catch {}
      killPidBestEffort(entry.pid);
      if (Number.isInteger(entry.pid) && entry.pid > 0) killedPids.add(entry.pid);
      pendingAuthSessions.delete(id);
      await cleanupSessionFiles(sessionDir, id);
    }
  }
  let names = [];
  try {
    names = await readdir(sessionDir);
  } catch {
    for (const pid of killedPids) await waitPidExitBestEffort(pid);
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (!SESSION_ID_RE.test(id)) continue;
    try {
      const raw = await readFile(path.join(sessionDir, name), 'utf8');
      const entry = JSON.parse(raw);
      if (entry?.agentId === agentId) {
        killPidBestEffort(entry.pid);
        if (Number.isInteger(entry.pid) && entry.pid > 0) killedPids.add(entry.pid);
        await cleanupSessionFiles(sessionDir, id);
      }
    } catch {
      await cleanupSessionFiles(sessionDir, id);
    }
  }
  for (const pid of killedPids) {
    await waitPidExitBestEffort(pid);
  }
}

async function loadPersistedAuthSession(sessionDir, sessionId) {
  if (!SESSION_ID_RE.test(String(sessionId || ''))) return null;
  try {
    const raw = await readFile(path.join(sessionDir, `${sessionId}.json`), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.sessionId !== sessionId) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function startAgentAuth(
  agentId,
  {
    method = null,
    env = resolveAgentEnv(),
    spawnImpl = nodeSpawn,
    timeoutMs = 15000,
    ttlMs = null,
    sessionDir = DEFAULT_AUTH_SESSION_DIR,
  } = {},
) {
  await pruneExpiredAuthSessions(Date.now(), sessionDir);
  const spec = AGENT_CATALOG[agentId];
  if (!spec) throw new Error(`Unsupported agent_id: ${agentId}`);
  const requestedMethod = method ? String(method).trim().toLowerCase() : null;
  if (requestedMethod && requestedMethod !== 'loopback' && requestedMethod !== 'device_code') {
    throw new Error(`Unsupported auth method: ${requestedMethod}`);
  }
  if (requestedMethod === 'device_code' && !spec.deviceAuthArgs) {
    throw new Error(`Device code authorization is not supported for ${agentId}`);
  }
  await supersedeAgentAuthSessions(agentId, sessionDir);
  const binaryPath = await findBinary(spec.binary, env);
  if (!binaryPath) throw new Error(`Agent CLI is not installed: ${agentId}`);

  const args = requestedMethod === 'device_code' ? spec.deviceAuthArgs : spec.authArgs;
  const effectiveTtlMs =
    ttlMs ?? (requestedMethod === 'device_code' ? 15 * 60 * 1000 : DEFAULT_AUTH_TTL_MS);
  const challengeReady = (parsed) =>
    requestedMethod === 'device_code'
      ? Boolean(parsed.auth_url && parsed.user_code && parsed.mode === 'device_code')
      : Boolean(parsed.auth_url);

  const sessionId = randomUUID();
  const homeDir = env.HOME && env.HOME !== '/root' ? env.HOME : DEFAULT_AGENT_HOME;
  const effectiveEnv = homeDir === env.HOME ? env : resolveAgentEnv(env, homeDir);
  const useDetachedPersistence = spawnImpl === nodeSpawn;

  let child;
  let challenge;
  let capturedOutput = '';

  if (useDetachedPersistence) {
    // Each control RPC runs in a short-lived SSH workbench-lifecycle.mjs process.
    // Spawn the CLI login process detached with file-backed stdio so its loopback
    // OAuth listener or RFC 8628 device-code poller stays alive after
    // workbench-lifecycle.mjs exits.
    await ensureAuthSessionDir(sessionDir);
    const logPath = path.join(sessionDir, `${sessionId}.log`);
    const logFd = openSync(logPath, 'w', 0o600);
    try {
      child = spawnImpl(binaryPath, args, {
        cwd: homeDir,
        env: effectiveEnv,
        stdio: ['ignore', logFd, logFd],
        detached: true,
        ...childIdentity(),
      });
    } finally {
      closeSync(logFd);
    }

    let exited = false;
    let exitCode = null;
    let spawnErr = null;
    child.once('error', (err) => { spawnErr = err; });
    child.once('exit', (code) => { exited = true; exitCode = code; });

    const deadline = Date.now() + timeoutMs;
    challenge = null;
    while (Date.now() < deadline) {
      if (spawnErr) {
        await cleanupSessionFiles(sessionDir, sessionId);
        throw spawnErr;
      }
      const text = await readFile(logPath, 'utf8').catch(() => '');
      capturedOutput = text;
      const parsed = extractAuthChallenge(text);
      if (challengeReady(parsed)) {
        challenge = parsed;
        break;
      }
      if (exited) {
        await cleanupSessionFiles(sessionDir, sessionId);
        const tail = sanitizeAuthDiagnostic(text);
        throw new Error(`Agent login exited before emitting auth URL (code ${exitCode})${tail ? `: ${tail}` : ''}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!challenge) {
      killPidBestEffort(child.pid);
      await cleanupSessionFiles(sessionDir, sessionId);
      throw new Error(
        requestedMethod === 'device_code'
          ? 'Timed out waiting for agent CLI device authorization code'
          : 'Timed out waiting for agent CLI OAuth URL',
      );
    }
    if (challenge.mode === 'code_paste' && !challenge.callback_port && child.pid) {
      const listenPort = await findPidLoopbackListenPort(child.pid);
      if (listenPort) {
        challenge = { ...challenge, callback_port: listenPort, mode: 'loopback' };
      }
    }
  } else {
    child = spawnImpl(binaryPath, args, {
      cwd: homeDir,
      env: effectiveEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...childIdentity(),
    });

    let buffer = '';
    challenge = await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const parsed = extractAuthChallenge(buffer);
        if (challengeReady(parsed)) {
          resolve(parsed);
        } else {
          try { child.kill('SIGTERM'); } catch {}
          reject(
            new Error(
              requestedMethod === 'device_code'
                ? 'Timed out waiting for agent CLI device authorization code'
                : 'Timed out waiting for agent CLI OAuth URL',
            ),
          );
        }
      }, timeoutMs);

      const onChunk = (chunk) => {
        buffer += String(chunk || '');
        capturedOutput = buffer;
        if (settled) return;
        const parsed = extractAuthChallenge(buffer);
        if (challengeReady(parsed)) {
          settled = true;
          clearTimeout(timer);
          resolve(parsed);
        }
      };
      child.stdout?.on('data', onChunk);
      child.stderr?.on('data', onChunk);
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const parsed = extractAuthChallenge(buffer);
        if (challengeReady(parsed)) resolve(parsed);
        else {
          const tail = sanitizeAuthDiagnostic(buffer);
          reject(new Error(`Agent login exited before emitting auth URL (code ${code})${tail ? `: ${tail}` : ''}`));
        }
      });
    });
  }

  const expiresAt = Date.now() + effectiveTtlMs;
  const sessionRecord = {
    sessionId,
    agentId,
    pid: child.pid || null,
    callbackPort: challenge.callback_port,
    userCode: challenge.user_code || null,
    authUrl: challenge.auth_url,
    mode: challenge.mode,
    expiresAt,
    homeDir,
  };

  if (useDetachedPersistence) {
    await writeFile(
      path.join(sessionDir, `${sessionId}.json`),
      JSON.stringify(sessionRecord),
      { mode: 0o600 },
    );
    child.unref?.();
  }

  const memEntry = {
    ...sessionRecord,
    child,
    env: effectiveEnv,
    outputBuffer: capturedOutput,
  };
  if (!useDetachedPersistence && child) {
    const appendOutput = (chunk) => {
      if (memEntry.outputBuffer.length < 32 * 1024) {
        memEntry.outputBuffer += String(chunk || '');
      }
    };
    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);
  }
  pendingAuthSessions.set(sessionId, memEntry);

  return {
    session_id: sessionId,
    agent_id: agentId,
    auth_url: challenge.auth_url,
    callback_port: challenge.callback_port,
    user_code: challenge.user_code || null,
    mode: challenge.mode,
    expires_at: new Date(expiresAt).toISOString(),
  };
}

export async function pollAgentAuth(
  { session_id: sessionId },
  { env = resolveAgentEnv(), execImpl = execFileAsync, sessionDir = DEFAULT_AUTH_SESSION_DIR } = {},
) {
  await pruneExpiredAuthSessions(Date.now(), sessionDir);
  let session = pendingAuthSessions.get(sessionId);
  const fromMemory = Boolean(session);
  if (!session) {
    session = await loadPersistedAuthSession(sessionDir, sessionId);
  }
  if (!session) {
    throw new Error('Unknown or expired auth session');
  }
  if (session.expiresAt <= Date.now()) {
    try { session.child?.kill('SIGTERM'); } catch {}
    killPidBestEffort(session.pid);
    pendingAuthSessions.delete(sessionId);
    await cleanupSessionFiles(sessionDir, sessionId);
    return {
      status: 'expired',
      agent_id: session.agentId,
      mode: session.mode,
      auth_state: 'needs_auth',
      error: 'Authorization session expired. Please start sign-in again.',
    };
  }

  const spec = AGENT_CATALOG[session.agentId];
  if (!spec) {
    pendingAuthSessions.delete(sessionId);
    await cleanupSessionFiles(sessionDir, sessionId);
    throw new Error(`Unsupported agent_id: ${session.agentId}`);
  }
  const homeDir = session.homeDir || session.env?.HOME || env.HOME || DEFAULT_AGENT_HOME;
  const effectiveEnv =
    session.env || (homeDir === env.HOME ? env : resolveAgentEnv(env, homeDir));
  const binaryPath = await findBinary(spec.binary, effectiveEnv);
  const alive = fromMemory && session.child
    ? session.child.exitCode === null
    : isPidAlive(session.pid);

  const { authState, account } = await inspectAuthDetails(spec, homeDir, true, {
    binaryPath,
    env: effectiveEnv,
    execImpl,
  });

  if (authState === 'logged_in') {
    if (alive) {
      await waitPidExitBestEffort(session.pid, 400);
      if (isPidAlive(session.pid)) {
        try { session.child?.kill('SIGTERM'); } catch {}
        killPidBestEffort(session.pid);
      }
    }
    pendingAuthSessions.delete(sessionId);
    await cleanupSessionFiles(sessionDir, sessionId);
    return {
      status: 'logged_in',
      agent_id: session.agentId,
      mode: session.mode,
      auth_state: 'logged_in',
      ...(account ? { account } : {}),
    };
  }

  if (alive) {
    return {
      status: 'pending',
      agent_id: session.agentId,
      mode: session.mode,
      auth_state: authState,
      auth_url: session.authUrl || null,
      user_code: session.userCode || null,
    };
  }

  // Child process exited without achieving logged_in state.
  let rawLog = '';
  if (SESSION_ID_RE.test(String(sessionId || ''))) {
    rawLog = await readFile(path.join(sessionDir, `${sessionId}.log`), 'utf8').catch(() => '');
  }
  if (!rawLog) {
    rawLog = session.outputBuffer || '';
  }
  const diagnostic = sanitizeAuthDiagnostic(rawLog);
  pendingAuthSessions.delete(sessionId);
  await cleanupSessionFiles(sessionDir, sessionId);
  return {
    status: 'failed',
    agent_id: session.agentId,
    mode: session.mode,
    auth_state: authState,
    error: diagnostic || 'Authorization did not complete. Please try again.',
  };
}

export async function logoutAgent(
  agentId,
  { env = resolveAgentEnv(), execImpl = execFileAsync, sessionDir = DEFAULT_AUTH_SESSION_DIR } = {},
) {
  const spec = AGENT_CATALOG[agentId];
  if (!spec) throw new Error(`Unsupported agent_id: ${agentId}`);
  await supersedeAgentAuthSessions(agentId, sessionDir);

  const homeDir = env.HOME && env.HOME !== '/root' ? env.HOME : DEFAULT_AGENT_HOME;
  const effectiveEnv = homeDir === env.HOME ? env : resolveAgentEnv(env, homeDir);
  const binaryPath = await findBinary(spec.binary, effectiveEnv);

  if (binaryPath && Array.isArray(spec.logoutArgs) && spec.logoutArgs.length > 0) {
    await runCliProbeQuick(binaryPath, spec.logoutArgs, effectiveEnv, execImpl, 5000);
  }

  const normalizedHome = path.resolve(homeDir);
  for (const rel of spec.credentialPaths) {
    const full = path.resolve(normalizedHome, rel);
    if (full.startsWith(normalizedHome + path.sep)) {
      await rm(full, { force: true }).catch(() => {});
    }
  }

  const installed = Boolean(binaryPath);
  const { authState } = await inspectAuthDetails(spec, homeDir, installed, {
    binaryPath,
    env: effectiveEnv,
    execImpl,
  });
  return {
    status: authState === 'logged_in' ? 'failed' : 'logged_out',
    agent_id: agentId,
    auth_state: authState,
  };
}

export function validateLoopbackCallbackUrl(rawUrl, expectedPort) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid OAuth callback URL');
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('OAuth loopback callback must use http');
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error('OAuth callback host must be loopback');
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port !== Number(expectedPort)) {
    throw new Error('OAuth callback port mismatch');
  }
  // Always normalize to 127.0.0.1 so DNS is never consulted.
  return `http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`;
}

export async function completeAgentAuth(
  { session_id: sessionId, callback_url: callbackUrl, code },
  { fetchImpl = globalThis.fetch, exitTimeoutMs = 15000, sessionDir = DEFAULT_AUTH_SESSION_DIR } = {},
) {
  await pruneExpiredAuthSessions(Date.now(), sessionDir);
  let session = pendingAuthSessions.get(sessionId);
  if (session) {
    if (session.mode === 'device_code') {
      return pollAgentAuth({ session_id: sessionId }, { env: session.env, sessionDir });
    }
    pendingAuthSessions.delete(sessionId);
  } else {
    session = await loadPersistedAuthSession(sessionDir, sessionId);
    if (session?.mode === 'device_code') {
      return pollAgentAuth({ session_id: sessionId }, { sessionDir });
    }
  }
  if (!session || session.expiresAt <= Date.now()) {
    killPidBestEffort(session?.pid);
    await cleanupSessionFiles(sessionDir, sessionId);
    throw new Error('Unknown or expired auth session');
  }

  const spec = AGENT_CATALOG[session.agentId];
  if (!spec) {
    await cleanupSessionFiles(sessionDir, sessionId);
    throw new Error(`Unsupported agent_id: ${session.agentId}`);
  }
  const homeDir = session.homeDir || session.env?.HOME || DEFAULT_AGENT_HOME;

  const stopSession = () => {
    try { session.child?.kill('SIGTERM'); } catch {}
    killPidBestEffort(session.pid);
  };

  try {
    if (session.mode === 'loopback') {
      if (!callbackUrl) {
        stopSession();
        throw new Error('callback_url is required for loopback OAuth completion');
      }
      const localUrl = validateLoopbackCallbackUrl(callbackUrl, session.callbackPort);
      let response;
      try {
        response = await fetchImpl(localUrl, { method: 'GET', redirect: 'manual' });
      } catch (err) {
        stopSession();
        throw new Error(`Local CLI OAuth callback request failed: ${err?.message || err}`);
      }
      if (response.status >= 400) {
        let snippet = '';
        if (typeof response.text === 'function') {
          try {
            snippet = String(await response.text() || '').replace(/\s+/g, ' ').trim().slice(0, 160);
          } catch {}
        }
        stopSession();
        throw new Error(
          `Local CLI OAuth callback rejected with HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`,
        );
      }
    } else {
      if (!code || typeof code !== 'string' || /[\r\n]/.test(code)) {
        stopSession();
        throw new Error('Invalid authorization code');
      }
      if (!session.child?.stdin) {
        stopSession();
        throw new Error('Interactive code-paste auth session is no longer attached');
      }
      session.child.stdin.write(`${code.trim()}\n`);
      session.child.stdin.end();
    }

    let exitCode = null;
    if (session.child) {
      exitCode = await new Promise((resolve) => {
        if (session.child.exitCode !== null) {
          resolve(session.child.exitCode);
          return;
        }
        const timer = setTimeout(() => {
          stopSession();
          resolve(null);
        }, exitTimeoutMs);
        session.child.once('exit', (codeValue) => {
          clearTimeout(timer);
          resolve(codeValue);
        });
      });
    } else {
      // Cross-process completion: poll until the detached login process exits
      // or the CLI itself confirms logged_in.
      const pollEnv = session.env || resolveAgentEnv(process.env, homeDir);
      const pollBinary = await findBinary(spec.binary, pollEnv);
      const deadline = Date.now() + exitTimeoutMs;
      while (Date.now() < deadline) {
        if (!isPidAlive(session.pid)) {
          exitCode = 0;
          break;
        }
        if (
          (await detectAuthState(spec, homeDir, true, {
            binaryPath: pollBinary,
            env: pollEnv,
          })) === 'logged_in'
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (isPidAlive(session.pid)) {
        await new Promise((r) => setTimeout(r, 300));
        if (isPidAlive(session.pid)) {
          stopSession();
        }
      }
    }

    const effectiveEnv = session.env || resolveAgentEnv(process.env, homeDir);
    const binaryPath = await findBinary(spec.binary, effectiveEnv);
    const { authState, account } = await inspectAuthDetails(spec, homeDir, true, {
      binaryPath,
      env: effectiveEnv,
    });
    return {
      status: authState === 'logged_in' ? 'logged_in' : 'failed',
      agent_id: session.agentId,
      auth_state: authState,
      ...(account ? { account } : {}),
      exit_code: exitCode,
    };
  } finally {
    await cleanupSessionFiles(sessionDir, sessionId);
  }
}

export function resolveSafeCwd(requestedCwd, repoRoot = ROOT) {
  const normalizedRoot = path.resolve(repoRoot);
  if (!requestedCwd) return normalizedRoot;
  const resolved = path.resolve(normalizedRoot, requestedCwd);
  if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + path.sep)) {
    throw new Error('Agent working directory escapes /workspace/repo');
  }
  return resolved;
}

export function buildCliRunArgs(agentId, { prompt, model, reasoningEffort, desktop = false }) {
  if (agentId === 'claude') {
    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
    if (desktop) args.push('--append-system-prompt', COMPUTER_USE_PROMPT);
    if (model) args.push('--model', model);
    if (reasoningEffort) args.push('--effort', reasoningEffort);
    return args;
  }
  if (agentId === 'codex') {
    const args = ['exec', '--json'];
    if (model) args.push('-m', model);
    if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
    args.push(prompt);
    return args;
  }
  if (agentId === 'opencode') {
    const args = ['run', '--format', 'json'];
    if (model) args.push('--model', model);
    args.push(prompt);
    return args;
  }
  if (agentId === 'pi') {
    const args = ['--print', prompt];
    if (model) args.push('--model', model);
    return args;
  }
  throw new Error(`Unsupported agent_id: ${agentId}`);
}

export async function runAgentTurn(
  {
    run_id: runId = randomUUID(),
    agent_id: agentId,
    prompt,
    model = null,
    reasoning_effort: reasoningEffort = null,
    cwd = null,
    repoRoot = ROOT,
  },
  { env = resolveAgentEnv(), spawnImpl = nodeSpawn, timeoutMs = DEFAULT_RUN_TIMEOUT_MS } = {},
) {
  const spec = AGENT_CATALOG[agentId];
  if (!spec) throw new Error(`Unsupported agent_id: ${agentId}`);
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required');
  const binaryPath = await findBinary(spec.binary, env);
  if (!binaryPath) throw new Error(`Agent CLI is not installed: ${agentId}`);
  const safeCwd = resolveSafeCwd(cwd, repoRoot);
  const desktop = Boolean(env?.PUPPYONE_DESKTOP === '1' || env?.DISPLAY);
  if (desktop && isRoot()) {
    void ensureScreenRunning().catch(() => {});
  }
  const args = buildCliRunArgs(agentId, { prompt, model, reasoningEffort, desktop });

  const runDir = DEFAULT_RUN_SESSION_DIR;
  const runFile = SESSION_ID_RE.test(String(runId || '')) ? path.join(runDir, `${runId}.json`) : null;
  const child = spawnImpl(binaryPath, args, {
    cwd: safeCwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
    ...childIdentity(),
  });
  activeRuns.set(runId, child);
  if (runFile && Number.isInteger(child.pid)) {
    await ensureAuthSessionDir(runDir).catch(() => {});
    await writeFile(runFile, JSON.stringify({ runId, pid: child.pid }), { mode: 0o600 }).catch(() => {});
  }

  let stdout = '';
  let stderr = '';
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void stopAgentRun(runId);
  }, timeoutMs);

  const exitCode = await new Promise((resolve, reject) => {
    child.stdout?.on('data', (chunk) => { stdout += String(chunk || ''); });
    child.stderr?.on('data', (chunk) => { stderr += String(chunk || ''); });
    child.once('error', reject);
    child.once('exit', (code) => resolve(code));
  }).finally(async () => {
    clearTimeout(timer);
    activeRuns.delete(runId);
    if (runFile) {
      await rm(runFile, { force: true }).catch(() => {});
    }
  });

  const events = [];
  const textParts = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      events.push(parsed);
      if (typeof parsed.result === 'string') textParts.push(parsed.result);
      else if (typeof parsed.text === 'string') textParts.push(parsed.text);
      else if (
        parsed.type === 'item.completed' &&
        parsed.item?.type === 'agent_message' &&
        typeof parsed.item?.text === 'string'
      ) {
        textParts.push(parsed.item.text);
      } else if (typeof parsed.part?.text === 'string') {
        textParts.push(parsed.part.text);
      } else if (parsed.type === 'assistant' && parsed.message?.content) {
        for (const block of parsed.message.content) {
          if (block?.type === 'text' && typeof block.text === 'string') textParts.push(block.text);
        }
      }
    } catch {
      textParts.push(trimmed);
    }
  }

  return {
    run_id: runId,
    agent_id: agentId,
    status: timedOut ? 'stopped' : exitCode === 0 ? 'succeeded' : 'failed',
    exit_code: exitCode,
    text: textParts.join('\n').trim() || stdout.trim(),
    stderr: stderr.trim() || null,
    events,
  };
}

export async function stopAgentRun(runId, { runDir = DEFAULT_RUN_SESSION_DIR } = {}) {
  const child = activeRuns.get(runId);
  if (child) {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGTERM');
      else child.kill('SIGTERM');
    } catch {
      try { child.kill('SIGTERM'); } catch {}
    }
    activeRuns.delete(runId);
    if (SESSION_ID_RE.test(String(runId || ''))) {
      await rm(path.join(runDir, `${runId}.json`), { force: true }).catch(() => {});
    }
    return { stopped: true, run_id: runId };
  }
  if (SESSION_ID_RE.test(String(runId || ''))) {
    const runFile = path.join(runDir, `${runId}.json`);
    try {
      const parsed = JSON.parse(await readFile(runFile, 'utf8'));
      if (Number.isInteger(parsed?.pid) && isPidAlive(parsed.pid)) {
        killPidBestEffort(parsed.pid);
        await rm(runFile, { force: true }).catch(() => {});
        return { stopped: true, run_id: runId };
      }
    } catch {
      // no persisted active run
    }
  }
  return { stopped: false, run_id: runId };
}
