/**
 * One-shot CLI turn execution and cancellation confined strictly to `/workspace/repo`.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../git.mjs';
import {
  COMPUTER_USE_PROMPT,
  computerUsePromptForState,
  desktopRuntimeEnv,
  ensureScreenRunning,
} from '../screen/supervisor.mjs';
import { readComputerUseState } from '../layers/state.mjs';
import { ensureAuthSessionDir, isPidAlive, terminatePid } from './login.mjs';
import { AGENT_CATALOG, childIdentity, findBinary, isRoot, resolveAgentEnv } from './status.mjs';
import { isPathInside, isWindows, prepareSpawnInvocation } from '../platform/index.mjs';

export const DEFAULT_RUN_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_RUN_SESSION_DIR = path.join(os.tmpdir(), 'puppyone-agent-runs');
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const activeRuns = new Map();

export function resolveSafeCwd(requestedCwd, repoRoot = ROOT) {
  const normalizedRoot = path.resolve(repoRoot);
  if (!requestedCwd) return normalizedRoot;
  const resolved = path.resolve(normalizedRoot, requestedCwd);
  if (!isPathInside(resolved, normalizedRoot)) {
    throw new Error(`Agent working directory escapes ${repoRoot}`);
  }
  return resolved;
}

export function buildCliRunArgs(
  agentId,
  { prompt, model, reasoningEffort, desktop = false, computerUsePrompt = null },
) {
  if (agentId === 'claude') {
    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
    const promptNote = computerUsePrompt || (desktop ? COMPUTER_USE_PROMPT : null);
    if (promptNote) args.push('--append-system-prompt', promptNote);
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
  if (agentId === 'copilot') {
    // `-s` prints only the agent's answer, so stdout is the reply text.
    const args = ['-p', prompt, '-s', '--allow-all-tools', '--no-auto-update', '--no-color'];
    if (model) args.push('--model', model);
    if (reasoningEffort) args.push('--reasoning-effort', reasoningEffort);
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
  const cuState = readComputerUseState({
    stateDir: env?.PUPPYONE_LAYERS_STATE_DIR || undefined,
  });
  let effectiveEnv = env;
  let desktop = false;
  let computerUsePrompt = null;
  if (cuState !== null) {
    computerUsePrompt = computerUsePromptForState(cuState);
    if (cuState.state === 'ready' || cuState.state === 'preparing') {
      desktop = true;
      effectiveEnv = { ...env, ...desktopRuntimeEnv(env) };
    }
    if (cuState.state === 'ready' && isRoot()) {
      void ensureScreenRunning().catch(() => {});
    }
  } else {
    desktop = Boolean(env?.PUPPYONE_DESKTOP === '1' || env?.DISPLAY);
    if (desktop && isRoot()) {
      void ensureScreenRunning().catch(() => {});
    }
  }
  const args = buildCliRunArgs(agentId, { prompt, model, reasoningEffort, desktop, computerUsePrompt });

  const runDir = DEFAULT_RUN_SESSION_DIR;
  const runFile = SESSION_ID_RE.test(String(runId || '')) ? path.join(runDir, `${runId}.json`) : null;
  const invocation = prepareSpawnInvocation(binaryPath, args);
  const child = spawnImpl(invocation.command, invocation.args, {
    cwd: safeCwd,
    env: effectiveEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !isWindows,
    windowsHide: true,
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
  const plainText = agentId === 'copilot';
  for (const line of plainText ? [] : stdout.split(/\r?\n/)) {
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
    if (child.pid) {
      await terminatePid(child.pid);
    } else {
      try { child.kill('SIGKILL'); } catch {}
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
        await terminatePid(parsed.pid);
        await rm(runFile, { force: true }).catch(() => {});
        return { stopped: true, run_id: runId };
      }
    } catch {
      // no persisted active run
    }
  }
  return { stopped: false, run_id: runId };
}
