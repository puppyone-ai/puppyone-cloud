/**
 * One-shot Agent Client Protocol probe: start the CLI's ACP server, open one
 * session, report whether the CLI is signed in and which models it offers,
 * then stop the process.
 *
 * Used for CLIs whose only reliable "am I signed in?" signal is the server's
 * own answer (GitHub Copilot answers `session/new` with -32000 "Authentication
 * required" until `copilot login` has completed).
 */

import { spawn as nodeSpawn } from 'node:child_process';

const AUTH_REQUIRED_CODE = -32000;

function childIdentity() {
  return typeof process.getuid === 'function' && process.getuid() === 0
    ? { uid: 1000, gid: 1000 }
    : {};
}

/**
 * @returns {Promise<
 *   | { status: 'ready', sessionId: string | null, models: object | null }
 *   | { status: 'auth_required' }
 *   | null
 * >} `null` when the probe could not reach a definite answer (spawn failure,
 * timeout, unexpected error).
 */
export async function probeAcpSession(
  binaryPath,
  args,
  { env = process.env, cwd, spawnImpl = nodeSpawn, timeoutMs = 10_000 } = {},
) {
  if (!binaryPath) return null;
  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child) {
        try { child.stdin?.end(); } catch {}
        try { child.kill('SIGTERM'); } catch {}
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const write = (message) => {
      if (settled || !child?.stdin || child.stdin.destroyed) return;
      try { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); } catch {}
    };
    try {
      child = spawnImpl(binaryPath, args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
        ...childIdentity(),
      });
    } catch {
      finish(null);
      return;
    }
    child.stdin?.on('error', () => {});
    child.on('error', () => finish(null));
    child.on('close', () => finish(null));
    child.stdout?.on('data', (chunk) => {
      if (settled) return;
      buffer += chunk.toString('utf8');
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          if (message.error) {
            finish(null);
            return;
          }
          write({ id: 2, method: 'session/new', params: { cwd, mcpServers: [] } });
        } else if (message.id === 2) {
          if (message.error) {
            const authRequired =
              message.error.code === AUTH_REQUIRED_CODE &&
              /auth/i.test(String(message.error.message || ''));
            finish(authRequired ? { status: 'auth_required' } : null);
            return;
          }
          finish({
            status: 'ready',
            sessionId: typeof message.result?.sessionId === 'string' ? message.result.sessionId : null,
            models: message.result?.models ?? null,
          });
          return;
        }
      }
    });
    write({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {} },
    });
  });
}

/** ACP `session/new` `models` block → the catalog's normalized model rows input. */
export function acpModelsToRaw(models) {
  const available = Array.isArray(models?.availableModels) ? models.availableModels : [];
  const currentId = models?.currentModelId;
  return available.map((entry) => ({
    ...entry,
    isDefault: Boolean(currentId && (entry.modelId === currentId || entry.id === currentId)),
  }));
}
