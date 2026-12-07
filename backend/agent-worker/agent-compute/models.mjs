/**
 * Live model probing directly from installed, logged-in BYO CLIs inside the
 * Personal Agent VM (never fabricating static/stale model lists).
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { ROOT } from '../git.mjs';

const AGENT_UID = 1000;
const AGENT_GID = 1000;

function childIdentity() {
  return typeof process.getuid === 'function' && process.getuid() === 0
    ? { uid: AGENT_UID, gid: AGENT_GID }
    : {};
}

export function normalizeLiveModelList(rawModels) {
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

export async function probeLiveModels(
  agentId,
  binaryPath,
  { env = process.env, spawnImpl = nodeSpawn, timeoutMs = 12_000 } = {},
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
        try { child.stdin?.end(); } catch {}
        try { child.kill('SIGTERM'); } catch {}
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
      try { child.stdin.write(`${line}\n`); } catch {}
    };
    child.stdin?.on('error', () => {});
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
        try { parsed = JSON.parse(line); } catch { continue; }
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
