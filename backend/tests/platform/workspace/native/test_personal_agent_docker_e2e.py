"""Real Docker container + real FastAPI HTTP/WebSocket E2E tests for Personal BYO Agent VM.

Exercises the full stack with ZERO mocked container/execd/WebSocket layers:
1. Real Docker sandbox container (`DockerRuntimeProvider`, `--read-only`, `--cap-drop=ALL`,
   `--security-opt=no-new-privileges`, persistent `/home/node` volume).
2. Real `WorkbenchChannel` lifecycle capabilities (`agent_host: 1`, `agent_host_version: 2`,
   `thin_executor: 1`), in-place `apply_profile` -> `replace_compute` preserving `/home/node`.
3. Real `agent-discover`, `agent-inspect`, and cross-process loopback `agent-auth-start` ->
   `agent-auth-callback` inside the container.
4. Real FastAPI `workbench_router` served over local HTTP/WebSocket (`uvicorn`):
   - `POST .../personal-agent/exec/ticket` (owner ok, cross-user 403, single-use enforcement)
   - `WS .../personal-agent/exec/stream` -> `DockerRuntimeProvider.open_stream("agent_exec")`
     -> `exec-relay.mjs` -> resident `0600` root-owned `execd` Unix socket
   - Security boundaries: UID 1000 / GID 1000, HOME=/home/node, cwd=/workspace/repo,
     Control Plane binary allowlist (`sh` rejected), `fs.stat_non_empty` symlink-escape guard,
     `loopback.replay` sealed-port SSRF block
   - Interactive `codex app-server --listen stdio://` JSON-RPC + multi-byte UTF-8 +
     abrupt WebSocket disconnect + fresh ticket `proc.attach { from_seq }` replay + `proc.stop`.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import shutil
import socket
import subprocess
import threading
import time
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import httpx
import pytest
import uvicorn
import websockets
from fastapi import FastAPI
from fastapi.responses import JSONResponse

from src.config import settings
from src.platform.access.adapters.api import workbench_router
import src.platform.agent_compute.router as agent_compute_router
from src.platform.agent_compute.exec_bridge import SUBPROTOCOL, TICKET_PREFIX
from src.platform.auth.dependencies import get_current_user
from src.platform.sandbox.providers.docker.provider import DockerRuntimeProvider
from src.platform.workspace.errors import WorkspaceError
from src.platform.workspace.execution.workbench_host import WorkbenchChannel
from src.platform.workspace.service import WorkbenchService

DOCKER_IMAGE = os.environ.get("PUPPYONE_E2E_SANDBOX_IMAGE", "puppyone-cloud-agent:e2e-test")

# Realistic mock `codex` binary installed inside the container at `/home/node/.local/bin/codex`
# supporting `--version`, `login` (loopback OAuth), and `app-server --listen stdio://`.
FAKE_CODEX_SCRIPT = r"""#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex-cli 0.99.0-docker-e2e');
  process.exit(0);
}

if (args[0] === 'login' && args[1] === 'status') {
  const authPath = path.join(process.env.HOME || '/home/node', '.codex', 'auth.json');
  if (fs.existsSync(authPath)) {
    console.log('Logged in using ChatGPT');
    process.exit(0);
  }
  console.log('Not logged in');
  process.exit(1);
}

if (args[0] === 'logout') {
  const authPath = path.join(process.env.HOME || '/home/node', '.codex', 'auth.json');
  fs.rmSync(authPath, { force: true });
  process.exit(0);
}

if (args[0] === 'login' && args[1] === '--device-auth') {
  console.log('Follow these steps to sign in with ChatGPT using device code authorization:');
  console.log('1. Open this link in your browser and sign in to your account');
  console.log('   https://auth.openai.com/codex/device');
  console.log('2. Enter this one-time code (expires in 15 minutes)');
  console.log('   DOCK-12345');
  const approvePath = path.join(process.env.HOME || '/home/node', '.codex', 'approve-device');
  const timer = setInterval(() => {
    if (fs.existsSync(approvePath)) {
      clearInterval(timer);
      const dir = path.join(process.env.HOME || '/home/node', '.codex');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.rmSync(approvePath, { force: true });
      fs.writeFileSync(
        path.join(dir, 'auth.json'),
        JSON.stringify({ auth_mode: 'chatgpt', access_token: 'e2e-device-secret-never-leak' }),
        { mode: 0o600 }
      );
      process.exit(0);
    }
  }, 50);
  return;
}

if (args[0] === 'login') {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/auth/callback' && u.searchParams.get('code')) {
      const dir = path.join(process.env.HOME || '/home/node', '.codex');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(dir, 'auth.json'),
        JSON.stringify({ access_token: 'e2e-secret-token-never-leak', code: u.searchParams.get('code') }),
        { mode: 0o600 }
      );
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      setTimeout(() => { server.close(); process.exit(0); }, 50);
      return;
    }
    res.writeHead(400);
    res.end('bad');
  });
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    console.log(`Open https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A${port}%2Fauth%2Fcallback&state=e2e`);
  });
  return;
}

if (args[0] === 'app-server') {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  let activeTimer = null;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let rpc;
    try { rpc = JSON.parse(trimmed); } catch { return; }
    const method = rpc.method;
    if (method === 'initialize') {
      send({ id: rpc.id, result: { serverInfo: { name: 'codex-docker-e2e', version: '0.99.0' } } });
    } else if (method === 'account/read') {
      send({ id: rpc.id, result: { account: { type: 'chatgpt' }, requiresOpenaiAuth: false } });
    } else if (method === 'model/list') {
      send({
        id: rpc.id,
        result: {
          data: [{
            id: 'gpt-5.4',
            model: 'gpt-5.4',
            displayName: 'GPT-5.4',
            supportedReasoningEfforts: [
              { reasoningEffort: 'low' },
              { reasoningEffort: 'medium' },
              { reasoningEffort: 'high' },
            ],
            defaultReasoningEffort: 'medium',
          }],
        },
      });
    } else if (method === 'thread/start') {
      send({ id: rpc.id, result: { thread: { id: 'thr-docker-1', preview: 'Docker E2E' } } });
    } else if (method === 'turn/start') {
      const prompt = JSON.stringify(rpc.params?.input || '');
      const envMeta = `uid=${process.getuid()} gid=${process.getgid()} home=${process.env.HOME} cwd=${process.cwd()}`;
      send({ id: rpc.id, result: { turn: { id: 'turn-docker-1' } } });
      send({ method: 'turn/started', params: { threadId: 'thr-docker-1', turn: { id: 'turn-docker-1' } } });
      send({
        method: 'item/started',
        params: {
          threadId: 'thr-docker-1',
          turnId: 'turn-docker-1',
          item: { id: 'cmd-docker-1', type: 'commandExecution', command: 'id && pwd', status: 'inProgress' },
        },
      });
      send({
        method: 'item/completed',
        params: {
          threadId: 'thr-docker-1',
          turnId: 'turn-docker-1',
          item: {
            id: 'cmd-docker-1',
            type: 'commandExecution',
            command: 'id && pwd',
            status: 'completed',
            aggregatedOutput: envMeta,
          },
        },
      });
      send({
        method: 'item/agentMessage/delta',
        params: { threadId: 'thr-docker-1', turnId: 'turn-docker-1', itemId: 'm1', delta: `你好 Docker (${envMeta}) ` },
      });
      if (prompt.includes('DELAY_FOR_RECONNECT')) {
        activeTimer = setTimeout(() => {
          send({
            method: 'item/agentMessage/delta',
            params: { threadId: 'thr-docker-1', turnId: 'turn-docker-1', itemId: 'm1', delta: '断线重连后补发成功!' },
          });
          send({
            method: 'turn/completed',
            params: { threadId: 'thr-docker-1', turn: { id: 'turn-docker-1', status: 'completed' } },
          });
        }, 600);
      } else if (prompt.includes('WAIT_FOR_INTERRUPT')) {
        activeTimer = setTimeout(() => {
          send({
            method: 'turn/completed',
            params: { threadId: 'thr-docker-1', turn: { id: 'turn-docker-1', status: 'completed' } },
          });
        }, 30000);
      } else {
        send({
          method: 'item/agentMessage/delta',
          params: { threadId: 'thr-docker-1', turnId: 'turn-docker-1', itemId: 'm1', delta: '流式完成!' },
        });
        send({
          method: 'turn/completed',
          params: { threadId: 'thr-docker-1', turn: { id: 'turn-docker-1', status: 'completed' } },
        });
      }
    } else if (method === 'turn/interrupt') {
      if (activeTimer) clearTimeout(activeTimer);
      send({ id: rpc.id, result: {} });
      send({
        method: 'turn/completed',
        params: { threadId: 'thr-docker-1', turn: { id: 'turn-docker-1', status: 'interrupted' } },
      });
    }
  });
  return;
}

if (args[0] === 'whoami-env') {
  console.log(JSON.stringify({
    uid: process.getuid(),
    gid: process.getgid(),
    home: process.env.HOME,
    cwd: process.cwd(),
  }));
  process.exit(0);
}

console.error('unexpected args:', args.join(' '));
process.exit(2);
"""


FAKE_CLAUDE_SCRIPT = r"""#!/usr/bin/env node
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('2.1.0-docker-e2e (Claude Code)');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
let activeTimer = null;
const envMeta = `uid=${process.getuid()} gid=${process.getgid()} home=${process.env.HOME} cwd=${process.cwd()}`;
let sid = 'claude-docker-sess-1';
for (let i = 0; i < args.length; i += 1) {
  if ((args[i] === '--session-id' || args[i] === '--resume') && args[i + 1]) {
    sid = args[i + 1];
  }
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  if (msg.type === 'control_request') {
    const reqId = msg.request_id;
    const sub = msg.request?.subtype;
    if (sub === 'initialize') {
      send({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: reqId,
          response: {
            account: { email: 'docker@puppyone.test', subscriptionType: 'pro' },
            models: [{ value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', supportedEffortLevels: ['low', 'medium', 'high'] }],
            commands: [],
          },
        },
      });
    } else if (sub === 'interrupt') {
      if (activeTimer) clearTimeout(activeTimer);
      send({ type: 'control_response', response: { subtype: 'success', request_id: reqId, response: {} } });
      send({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid, errors: ['Request was aborted.'] });
      setTimeout(() => process.exit(0), 20);
    } else {
      send({ type: 'control_response', response: { subtype: 'success', request_id: reqId, response: {} } });
    }
    return;
  }
  if (msg.type === 'user') {
    if (typeof msg.session_id === 'string' && msg.session_id.trim()) {
      sid = msg.session_id.trim();
    }
    const prompt = JSON.stringify(msg.message?.content || '');
    send({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-4-6' });
    send({
      type: 'stream_event',
      session_id: sid,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `你好 Claude Docker (${envMeta}) ` } },
    });
    if (prompt.includes('WAIT_FOR_INTERRUPT')) {
      activeTimer = setTimeout(() => {
        send({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'timeout' });
      }, 30000);
      return;
    }
    send({
      type: 'assistant',
      session_id: sid,
      message: {
        id: 'msg-claude-1',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tool-claude-1', name: 'Bash', input: { command: 'id && pwd' } }],
      },
    });
    send({
      type: 'user',
      session_id: sid,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-claude-1', content: envMeta, is_error: false }],
      },
    });
    send({
      type: 'stream_event',
      session_id: sid,
      event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '流式完成!' } },
    });
    send({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: sid,
      result: `你好 Claude Docker (${envMeta}) 流式完成!`,
    });
  }
});
"""

FAKE_OPENCODE_SCRIPT = r"""#!/usr/bin/env node
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('1.2.0-docker-e2e');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
let activeTimer = null;
let pendingPromptId = null;
const envMeta = `uid=${process.getuid()} gid=${process.getgid()} home=${process.env.HOME} cwd=${process.cwd()}`;
const sid = 'opencode-docker-sess-1';

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let rpc;
  try { rpc = JSON.parse(trimmed); } catch { return; }
  const method = rpc.method;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: rpc.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'opencode-docker-e2e', version: '1.2.0' },
        agentCapabilities: { loadSession: true },
        authMethods: [],
      },
    });
  } else if (method === 'session/new' || method === 'newSession') {
    send({
      jsonrpc: '2.0',
      id: rpc.id,
      result: {
        sessionId: sid,
        models: { currentModelId: 'openai/gpt-5.4', availableModels: [{ id: 'openai/gpt-5.4', modelId: 'openai/gpt-5.4', name: 'GPT-5.4' }] },
      },
    });
  } else if (method === 'session/prompt' || method === 'prompt') {
    const prompt = JSON.stringify(rpc.params?.prompt || '');
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `你好 OpenCode Docker (${envMeta}) ` } },
      },
    });
    if (prompt.includes('WAIT_FOR_INTERRUPT')) {
      pendingPromptId = rpc.id;
      activeTimer = setTimeout(() => {
        send({ jsonrpc: '2.0', id: rpc.id, result: { stopReason: 'end_turn' } });
      }, 30000);
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'tool_call', toolCallId: 'acp-tool-1', title: 'bash', kind: 'command', status: 'in_progress', rawInput: { command: 'id && pwd' } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'acp-tool-1', title: 'bash', kind: 'command', status: 'completed', rawOutput: envMeta },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '流式完成!' } },
      },
    });
    send({ jsonrpc: '2.0', id: rpc.id, result: { stopReason: 'end_turn' } });
  } else if (method === 'session/cancel' || method === 'cancel') {
    if (activeTimer) clearTimeout(activeTimer);
    if (pendingPromptId !== null) {
      const id = pendingPromptId;
      pendingPromptId = null;
      send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
    }
  } else if (rpc.id !== undefined) {
    send({ jsonrpc: '2.0', id: rpc.id, result: {} });
  }
});
"""

FAKE_PI_SCRIPT = r"""#!/usr/bin/env node
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('0.55.0-docker-e2e');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
let activeTimer = null;
const envMeta = `uid=${process.getuid()} gid=${process.getgid()} home=${process.env.HOME} cwd=${process.cwd()}`;
const sid = 'pi-docker-sess-1';

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let cmd;
  try { cmd = JSON.parse(trimmed); } catch { return; }
  const id = cmd.id;
  const type = cmd.type;
  if (type === 'get_state') {
    send({
      type: 'response',
      id,
      command: 'get_state',
      success: true,
      data: { sessionId: sid, isStreaming: false, model: { provider: 'openai', id: 'gpt-5.4' } },
    });
  } else if (type === 'get_available_models') {
    send({
      type: 'response',
      id,
      command: 'get_available_models',
      success: true,
      data: { models: [{ provider: 'openai', id: 'gpt-5.4', name: 'GPT-5.4', reasoning: true }] },
    });
  } else if (type === 'prompt') {
    const prompt = String(cmd.message || '');
    send({ type: 'response', id, command: 'prompt', success: true, data: {} });
    send({ type: 'agent_start' });
    send({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: `你好 Pi Docker (${envMeta}) ` },
    });
    if (prompt.includes('WAIT_FOR_INTERRUPT')) {
      activeTimer = setTimeout(() => {
        send({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'timeout' }] }] });
        send({ type: 'agent_settled' });
      }, 30000);
      return;
    }
    send({ type: 'tool_execution_start', toolCallId: 'pi-tool-1', toolName: 'bash', args: { command: 'id && pwd' } });
    send({
      type: 'tool_execution_end',
      toolCallId: 'pi-tool-1',
      toolName: 'bash',
      isError: false,
      result: { content: [{ type: 'text', text: envMeta }] },
    });
    send({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: '流式完成!' },
    });
    const finalMsg = {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: `你好 Pi Docker (${envMeta}) 流式完成!` }],
    };
    send({ type: 'message_end', message: finalMsg });
    send({ type: 'agent_end', messages: [finalMsg], willRetry: false });
    send({ type: 'agent_settled' });
  } else if (type === 'abort') {
    if (activeTimer) clearTimeout(activeTimer);
    send({ type: 'response', id, command: 'abort', success: true, data: {} });
    const abortedMsg = {
      role: 'assistant',
      stopReason: 'aborted',
      content: [{ type: 'text', text: `你好 Pi Docker (${envMeta}) ` }],
    };
    send({ type: 'agent_end', messages: [abortedMsg], willRetry: false });
    send({ type: 'agent_settled' });
  } else {
    send({ type: 'response', id, command: type, success: true, data: {} });
  }
});
"""


def _docker_available() -> bool:
    if not shutil.which("docker"):
        return False
    probe = subprocess.run(
        ["docker", "image", "inspect", DOCKER_IMAGE],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return probe.returncode == 0


REQUIRE_DOCKER = os.environ.get("PUPPYONE_E2E_REQUIRE_DOCKER", "").strip() in {"1", "true", "yes"}

pytestmark = pytest.mark.skipif(
    not REQUIRE_DOCKER and not _docker_available(),
    reason=f"Docker image {DOCKER_IMAGE} not built locally",
)


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _docker_exec(container: str, *cmd: str, user: str = "0:0") -> str:
    res = subprocess.run(
        ["docker", "exec", f"--user={user}", container, *cmd],
        check=True,
        capture_output=True,
        text=True,
    )
    return res.stdout


def _cleanup_docker(container: str, generation: str) -> None:
    subprocess.run(["docker", "rm", "-f", container], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for prefix in (
        "puppyone-workbench-files-",
        "puppyone-workbench-control-",
        "puppyone-workbench-home-",
    ):
        subprocess.run(
            ["docker", "volume", "rm", "-f", f"{prefix}{generation}"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )


def _make_personal_row(image: str, *, user_id: str = "user-alice", project_id: str = "proj-docker-e2e") -> dict:
    wb_id = str(uuid4())
    gen = str(uuid4())
    return {
        "id": wb_id,
        "generation": gen,
        "version": 1,
        "compute_epoch": 1,
        "user_id": user_id,
        "project_id": project_id,
        "is_default": False,
        "agent_registration_id": None,
        "workbench_kind": "personal_agent",
        "collaboration_mode": "shared_machine",
        "host_workbench_id": None,
        "internet_access": False,
        "state": "running",
        "target_ref": "refs/heads/workspace",
        "binding": {
            "provider": "docker",
            "profile": "personal_agent",
            "artifact": image,
        },
        "resource": {
            "provider": "docker",
            "resource_id": f"puppyone-e2e-pa-{gen[:8]}",
            "image_id": image,
            "workbench_id": wb_id,
            "workbench_generation": gen,
            "workspace_id": wb_id,
            "project_id": project_id,
        },
    }


def _install_fake_cli_matrix(container: str) -> None:
    """Install realistic protocol-speaking mock binaries for all 4 allowlisted
    BYO CLIs (`codex`, `claude`, `opencode`, `pi`) into `/home/node/.local/bin`."""
    scripts = {
        "codex": FAKE_CODEX_SCRIPT,
        "claude": FAKE_CLAUDE_SCRIPT,
        "opencode": FAKE_OPENCODE_SCRIPT,
        "pi": FAKE_PI_SCRIPT,
    }
    parts = [
        "mkdir -p /workspace/repo /home/node/.local/bin",
        "chown -R 1000:1000 /workspace /home/node",
    ]
    for name, source in scripts.items():
        encoded = base64.b64encode(source.encode("utf-8")).decode("ascii")
        parts.append(
            f"echo '{encoded}' | base64 -d > /home/node/.local/bin/{name} && "
            f"chmod 755 /home/node/.local/bin/{name} && "
            f"chown 1000:1000 /home/node/.local/bin/{name}"
        )
    _docker_exec(container, "sh", "-c", " && ".join(parts))


def _install_fake_codex(container: str) -> None:
    _install_fake_cli_matrix(container)


class _LiveUvicornServer:
    def __init__(self, app: FastAPI, port: int):
        self.port = port
        self.config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
        self.server = uvicorn.Server(self.config)
        self.thread = threading.Thread(target=self.server.run, daemon=True)

    def start(self) -> None:
        self.thread.start()
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            try:
                with socket.create_connection(("127.0.0.1", self.port), timeout=0.2):
                    return
            except OSError:
                time.sleep(0.05)
        raise RuntimeError("Uvicorn E2E server failed to start")

    def stop(self) -> None:
        self.server.should_exit = True
        self.thread.join(timeout=5)


@pytest.mark.asyncio
async def test_real_docker_personal_agent_lifecycle_upgrade_oauth_and_websocket_execd(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "docker")
    monkeypatch.setattr(settings, "CLOUD_AGENT_IMAGE", DOCKER_IMAGE)
    monkeypatch.setattr(settings, "JWT_SECRET", "docker-e2e-secret-key-at-least-32-bytes")

    row = _make_personal_row(DOCKER_IMAGE)
    container = row["resource"]["resource_id"]
    generation = row["generation"]

    provider = DockerRuntimeProvider()
    host = WorkbenchChannel(row, purpose="lifecycle")
    try:
        # 1. Allocate REAL hardened Docker container (--read-only, --cap-drop=ALL, persistent /home/node)
        await provider.allocate(host)
        row["resource"]["image_id"] = host.resource["image_id"]
        row["binding"]["artifact"] = host.resource["image_id"]
        _install_fake_codex(container)

        # Wait briefly for workbench-machine.mjs to initialize /run/puppyone-workbench
        await asyncio.sleep(0.5)

        # 2. Verify REAL lifecycle capabilities inside container
        ch = WorkbenchChannel(row, purpose="lifecycle")
        await ch.connect()
        try:
            cap = await ch.control("capabilities")
            assert cap["workbench_lifecycle"] == 1
            assert cap["agent_host"] == 1
            assert cap["agent_host_version"] == 2
            assert cap["thin_executor"] == 1

            # 3. Verify REAL agent-discover finds all 4 CLIs & cross-process loopback OAuth inside container
            discovered = await ch.control("agent-discover", {})
            by_id = {a["id"]: a for a in discovered["agents"]}
            for cli_id in ("codex", "claude", "opencode", "pi"):
                assert cli_id in by_id, f"missing {cli_id} in agent-discover"
                assert by_id[cli_id]["installed"] is True, f"{cli_id} not detected as installed"
            codex_entry = by_id["codex"]
            assert codex_entry["auth_state"] == "needs_auth"
            assert "device_code" in codex_entry.get("auth_methods", [])

            # 3a. Verify REAL RFC 8628 device-code OAuth (`codex login --device-auth`) + cross-process polling + logout
            dev_start = await ch.control(
                "agent-auth-start", {"agent_id": "codex", "method": "device_code"}
            )
            assert dev_start["mode"] == "device_code"
            assert dev_start["auth_url"] == "https://auth.openai.com/codex/device"
            assert dev_start["user_code"] == "DOCK-12345"
            assert dev_start["callback_port"] is None
        finally:
            await ch.close()

        # Poll from a fresh WorkbenchChannel: pending -> approve -> logged_in -> logout
        ch_dev = WorkbenchChannel(row, purpose="lifecycle")
        await ch_dev.connect()
        try:
            dev_pending = await ch_dev.control(
                "agent-auth-status",
                {"agent_id": "codex", "session_id": dev_start["session_id"]},
            )
            assert dev_pending["status"] == "pending"
            assert dev_pending["user_code"] == "DOCK-12345"

            _docker_exec(
                container,
                "sh",
                "-c",
                "mkdir -p /home/node/.codex && touch /home/node/.codex/approve-device && chown -R 1000:1000 /home/node/.codex",
            )
            dev_done = None
            for _ in range(40):
                dev_done = await ch_dev.control(
                    "agent-auth-status",
                    {"agent_id": "codex", "session_id": dev_start["session_id"]},
                )
                if dev_done["status"] != "pending":
                    break
                await asyncio.sleep(0.08)
            assert dev_done is not None
            assert dev_done["status"] == "logged_in"
            assert dev_done["auth_state"] == "logged_in"
            assert "e2e-device-secret-never-leak" not in json.dumps(dev_done)

            logged_out = await ch_dev.control("agent-auth-logout", {"agent_id": "codex"})
            assert logged_out["status"] == "logged_out"
            assert logged_out["auth_state"] == "needs_auth"

            # 3b. Now verify cross-process loopback PKCE OAuth inside container
            auth_start = await ch_dev.control("agent-auth-start", {"agent_id": "codex"})
            assert auth_start["mode"] == "loopback"
            assert isinstance(auth_start["callback_port"], int)
            callback_url = f"http://127.0.0.1:{auth_start['callback_port']}/auth/callback?code=docker_ok&state=e2e"
        finally:
            await ch_dev.close()

        # Complete OAuth from a BRAND-NEW WorkbenchChannel (proving detached loopback persistence)
        ch2 = WorkbenchChannel(row, purpose="lifecycle")
        await ch2.connect()
        try:
            completed = await ch2.control(
                "agent-auth-callback",
                {
                    "agent_id": "codex",
                    "session_id": auth_start["session_id"],
                    "callback_url": callback_url,
                },
            )
            assert completed["auth_state"] == "logged_in"
        finally:
            await ch2.close()

        # 4. Verify REAL in-place `apply_profile` -> `replace_compute` preserves `/home/node`!
        # Tag the same image under an alternate tag so `apply_profile` sees a real artifact change.
        upgraded_tag = f"puppyone-cloud-agent:e2e-upgraded-{generation[:8]}"
        subprocess.run(["docker", "tag", DOCKER_IMAGE, upgraded_tag], check=True)
        try:
            monkeypatch.setattr(settings, "CLOUD_AGENT_IMAGE", upgraded_tag)
            current_row_box = {"row": row}

            def update_binding_and_resource(old_row, binding, resource):
                updated = {
                    **old_row,
                    "version": int(old_row["version"]) + 1,
                    "binding": binding,
                    "resource": resource,
                }
                current_row_box["row"] = updated
                return updated

            fake_repo = SimpleNamespace(
                has_active_occupants=Mock(return_value=False),
                update_binding_and_resource=update_binding_and_resource,
                personal_agent_get=lambda u, p: current_row_box["row"] if p == row["project_id"] else None,
                activity=Mock(),
            )
            svc = WorkbenchService(
                Mock(),
                Mock(),
                Mock(),
                repository=fake_repo,
                authorization=Mock(),
                providers=lambda _name=None: DockerRuntimeProvider(),
            )
            svc.context = Mock(return_value=({"revision": {"version": 1}}, SimpleNamespace(org_id="org-1")))
            svc.lifecycle.ready = Mock(side_effect=lambda _r: asyncio.sleep(0))

            upgraded_row = await svc.lifecycle.apply_profile(
                row, user="user-alice", refresh_artifact=True
            )
            row = upgraded_row
            # Wait for new container's workbench-machine.mjs
            await asyncio.sleep(0.5)

            # Confirm `/home/node/.codex/auth.json` AND `/home/node/.local/bin/codex` SURVIVED container replacement!
            persisted = _docker_exec(container, "cat", "/home/node/.codex/auth.json")
            assert "e2e-secret-token-never-leak" in persisted
            assert "docker_ok" in persisted
            # Recreate /workspace/repo ownership if fresh
            _docker_exec(container, "sh", "-c", "mkdir -p /workspace/repo && chown 1000:1000 /workspace/repo")

            # 5. Spin up REAL FastAPI ASGI server + test REAL HTTP ticket + REAL WebSocket <-> Docker execd!
            active_user = {"id": "user-alice"}
            app = FastAPI()

            @app.exception_handler(WorkspaceError)
            async def _handle_ws_err(_req, exc: WorkspaceError):
                return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})

            app.include_router(workbench_router.router)
            app.include_router(agent_compute_router.router)
            app.include_router(agent_compute_router.legacy_router)
            app.state.workbench_service = svc
            app.dependency_overrides[workbench_router.get_workbench_service] = lambda: svc
            app.dependency_overrides[agent_compute_router.get_workbench_service] = lambda: svc
            app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(
                user_id=active_user["id"], role="authenticated"
            )

            port = _free_port()
            server = _LiveUvicornServer(app, port)
            server.start()
            try:
                base_http = f"http://127.0.0.1:{port}"
                base_ws = f"ws://127.0.0.1:{port}"
                ticket_url = f"{base_http}/api/v1/projects/{row['project_id']}/workbench/personal-agent/exec/ticket"
                stream_url = f"{base_ws}/api/v1/projects/{row['project_id']}/workbench/personal-agent/exec/stream"

                async with httpx.AsyncClient(trust_env=False) as http_client:
                    # 5a. Cross-user access MUST be rejected with 403 + structured stage!
                    active_user["id"] = "user-bob"
                    denied = await http_client.post(ticket_url)
                    assert denied.status_code == 403
                    assert denied.json()["detail"]["code"] == "personal_agent_ownership_mismatch"
                    assert denied.json()["detail"]["stage"] == "exec_admit"

                    # 5b. Owner receives valid single-use HMAC ticket!
                    active_user["id"] = "user-alice"
                    ok = await http_client.post(ticket_url)
                    assert ok.status_code == 200, ok.text
                    ticket_payload = ok.json()
                    assert ticket_payload["protocol"] == SUBPROTOCOL
                    assert ticket_payload["ticket_protocol_prefix"] == TICKET_PREFIX
                    ticket_1 = ticket_payload["ticket"]

                    # 5c. Open REAL WebSocket to `execd` inside Docker container
                    async with websockets.connect(
                        stream_url,
                        subprotocols=[SUBPROTOCOL, f"{TICKET_PREFIX}{ticket_1}"],
                        proxy=None,
                    ) as ws:
                        # Disallowed binary `sh` MUST be blocked at Control Plane!
                        await ws.send(json.dumps({
                            "type": "proc.spawn",
                            "req_id": "r-bad",
                            "binary": "sh",
                            "args": ["-c", "id"],
                        }))
                        err_frame = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
                        assert err_frame["type"] == "error"
                        assert err_frame["code"] == "binary_not_allowed"
                        assert err_frame["req_id"] == "r-bad"

                        # Security check: `fs.stat_non_empty` returns boolean only & blocks symlink escape!
                        _docker_exec(container, "ln", "-sf", "/etc/passwd", "/home/node/escape")
                        await ws.send(json.dumps({
                            "type": "fs.stat_non_empty",
                            "req_id": "r-stat",
                            "relative_paths": [".codex/auth.json", "escape", "../etc/passwd"],
                        }))
                        stat_frame = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
                        assert stat_frame["type"] == "fs.stat_result"
                        assert stat_frame["matches"][".codex/auth.json"] is True
                        assert stat_frame["matches"]["escape"] is False
                        assert stat_frame["matches"]["../etc/passwd"] is False
                        assert "e2e-secret-token" not in json.dumps(stat_frame)

                        # Verify UID 1000 / GID 1000 / HOME=/home/node / cwd=/workspace/repo
                        await ws.send(json.dumps({
                            "type": "proc.spawn",
                            "req_id": "r-id",
                            "proc_id": "proc-id-check",
                            "binary": "codex",
                            "args": ["whoami-env"],
                        }))
                        spawned = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
                        assert spawned["type"] == "proc.spawned"
                        stdout_bytes = b""
                        while True:
                            frame = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
                            if frame["type"] == "proc.stdout":
                                stdout_bytes += base64.b64decode(frame["data"])
                            elif frame["type"] == "proc.exit":
                                assert frame["code"] == 0
                                break
                        env_info = json.loads(stdout_bytes.decode("utf-8").strip())
                        assert env_info == {
                            "uid": 1000,
                            "gid": 1000,
                            "home": "/home/node",
                            "cwd": "/workspace/repo",
                        }

                        # Verify `/run/puppyone-workbench/exec.sock` is root-owned 0600!
                        sock_mode = _docker_exec(container, "stat", "-c", "%u:%g:%a", "/run/puppyone-workbench/exec.sock").strip()
                        assert sock_mode == "0:0:600", f"unexpected exec.sock permissions: {sock_mode}"

                        # Verify `loopback.replay` blocks sealed port 2049!
                        await ws.send(json.dumps({
                            "type": "loopback.replay",
                            "req_id": "r-ssrf",
                            "proc_id": "proc-id-check",
                            "callback_url": "http://127.0.0.1:2049/evil",
                        }))
                        ssrf_err = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
                        assert ssrf_err["type"] == "error"
                        assert ssrf_err["req_id"] == "r-ssrf"

                    # 5d. Replaying ticket_1 MUST be rejected!
                    with pytest.raises(Exception):
                        async with websockets.connect(
                            stream_url,
                            subprotocols=[SUBPROTOCOL, f"{TICKET_PREFIX}{ticket_1}"],
                            proxy=None,
                        ) as ws_replay:
                            await asyncio.wait_for(ws_replay.recv(), timeout=3)

                    # 5e. REAL disconnect + `proc.attach { from_seq }` zero-drop resume over REAL WebSockets!
                    t2 = (await http_client.post(ticket_url)).json()["ticket"]
                    proc_id = "proc-resume-e2e"
                    last_seq = 0
                    accumulated = b""
                    async with websockets.connect(
                        stream_url,
                        subprotocols=[SUBPROTOCOL, f"{TICKET_PREFIX}{t2}"],
                        proxy=None,
                    ) as ws1:
                        await ws1.send(json.dumps({
                            "type": "proc.spawn",
                            "req_id": "r-app",
                            "proc_id": proc_id,
                            "binary": "codex",
                            "args": ["app-server", "--listen", "stdio://"],
                        }))
                        assert json.loads(await asyncio.wait_for(ws1.recv(), timeout=10))["type"] == "proc.spawned"

                        async def send_rpc(obj: dict) -> None:
                            raw = (json.dumps(obj) + "\n").encode("utf-8")
                            await ws1.send(json.dumps({
                                "type": "proc.stdin",
                                "proc_id": proc_id,
                                "encoding": "base64",
                                "data": base64.b64encode(raw).decode("ascii"),
                            }))

                        await send_rpc({"id": 1, "method": "initialize", "params": {}})
                        await send_rpc({"id": 2, "method": "thread/start", "params": {}})
                        await send_rpc({
                            "id": 3,
                            "method": "turn/start",
                            "params": {"input": [{"type": "text", "text": "DELAY_FOR_RECONNECT"}]},
                        })
                        # Read until the first Chinese delta arrives, then ABRUPTLY CLOSE WS1!
                        while "你好 Docker" not in accumulated.decode("utf-8", errors="ignore"):
                            frame = json.loads(await asyncio.wait_for(ws1.recv(), timeout=10))
                            if frame.get("seq"):
                                last_seq = frame["seq"]
                            if frame["type"] == "proc.stdout":
                                accumulated += base64.b64decode(frame["data"])

                    # Wait briefly while the process keeps streaming inside Docker `execd` with NO client connected!
                    await asyncio.sleep(0.8)

                    # Reconnect with a fresh ticket and attach from `last_seq + 1`!
                    t3 = (await http_client.post(ticket_url)).json()["ticket"]
                    async with websockets.connect(
                        stream_url,
                        subprotocols=[SUBPROTOCOL, f"{TICKET_PREFIX}{t3}"],
                        proxy=None,
                    ) as ws2:
                        await ws2.send(json.dumps({
                            "type": "proc.attach",
                            "req_id": "r-attach",
                            "proc_id": proc_id,
                            "from_seq": last_seq + 1,
                        }))
                        attached = json.loads(await asyncio.wait_for(ws2.recv(), timeout=10))
                        assert attached["type"] == "proc.attached"
                        assert attached["truncated"] is False

                        while "turn/completed" not in accumulated.decode("utf-8", errors="ignore"):
                            frame = json.loads(await asyncio.wait_for(ws2.recv(), timeout=10))
                            assert frame.get("seq", last_seq + 1) > last_seq
                            if frame["type"] == "proc.stdout":
                                accumulated += base64.b64decode(frame["data"])

                        full_text = accumulated.decode("utf-8")
                        assert "你好 Docker" in full_text
                        assert "断线重连后补发成功!" in full_text

                        # Terminate cleanly with `proc.stop`
                        await ws2.send(json.dumps({
                            "type": "proc.stop",
                            "proc_id": proc_id,
                            "force": False,
                        }))
                        while True:
                            frame = json.loads(await asyncio.wait_for(ws2.recv(), timeout=10))
                            if frame["type"] == "proc.exit":
                                break

                        # 5f. Verify ALL 4 BYO CLIs (`codex`, `claude`, `opencode`, `pi`) spawn cleanly
                        # under UID 1000 inside Docker `execd` over real WebSocket!
                        for cli_bin in ("codex", "claude", "opencode", "pi"):
                            await ws2.send(json.dumps({
                                "type": "proc.spawn",
                                "req_id": f"r-ver-{cli_bin}",
                                "proc_id": f"proc-ver-{cli_bin}",
                                "binary": cli_bin,
                                "args": ["--version"],
                            }))
                            sp = json.loads(await asyncio.wait_for(ws2.recv(), timeout=10))
                            assert sp["type"] == "proc.spawned", f"{cli_bin} failed spawn: {sp}"
                            ver_out = b""
                            while True:
                                frame = json.loads(await asyncio.wait_for(ws2.recv(), timeout=10))
                                if frame["type"] == "proc.stdout":
                                    ver_out += base64.b64decode(frame["data"])
                                elif frame["type"] == "proc.exit":
                                    assert frame["code"] == 0, f"{cli_bin} exited {frame}"
                                    break
                            assert "docker-e2e" in ver_out.decode("utf-8"), f"{cli_bin} version mismatch: {ver_out}"

                # 6. Optional REAL Rust `po-agent` 4-CLI Matrix E2E (`codex`, `claude`, `opencode`, `pi`)
                # directly against this live FastAPI server + live Docker container!
                rust_repo = os.environ.get("PUPPYONE_RUST_REPO")
                if rust_repo:
                    cargo_bin = os.path.expanduser("~/.cargo/bin/cargo")
                    env = {
                        k: v
                        for k, v in os.environ.items()
                        if k.lower() not in {"http_proxy", "https_proxy", "all_proxy"}
                    }
                    env.update(
                        {
                            "NO_PROXY": "127.0.0.1,localhost",
                            "no_proxy": "127.0.0.1,localhost",
                            "PUPPYONE_LIVE_EXEC_E2E_HTTP_BASE": f"{base_http}/api/v1",
                            "PUPPYONE_LIVE_EXEC_E2E_PROJECT_ID": row["project_id"],
                        }
                    )
                    proc = await asyncio.create_subprocess_exec(
                        cargo_bin,
                        "test",
                        "-p",
                        "po-agent",
                        "--features",
                        "test-support",
                        "live_docker_e2e_multi_cli_matrix_over_real_fastapi_ws",
                        "--",
                        "--ignored",
                        "--nocapture",
                        cwd=rust_repo,
                        env=env,
                        stdout=asyncio.subprocess.PIPE,
                        stderr=asyncio.subprocess.STDOUT,
                    )
                    out, _ = await asyncio.wait_for(proc.communicate(), timeout=180)
                    decoded = out.decode(errors="replace")
                    assert proc.returncode == 0, f"Rust live Docker E2E failed:\n{decoded}"
                    assert "1 passed; 0 failed" in decoded, (
                        f"Expected Rust live Docker E2E to execute 1 test, got:\n{decoded}"
                    )
            finally:
                server.stop()
        finally:
            subprocess.run(["docker", "rmi", "-f", upgraded_tag], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    finally:
        await provider.aclose()
        _cleanup_docker(container, generation)


@pytest.mark.asyncio
async def test_real_docker_personal_agent_open_upgrade_and_worker_lost_recovery(monkeypatch):
    """Real Docker E2E proving:
    1. `POST /personal-agent/open` upgrades a stale running container in place
       while preserving `/home/node` and returns 200 (never 503).
    2. `GET /personal-agent/agents` discovers installed CLIs over real HTTP.
    3. When the underlying container vanishes (`docker rm -f` -> `WorkerLost`),
       BOTH `GET /personal-agent/agents` AND `POST /personal-agent/exec/ticket`
       pause the lost row via `lifecycle_claim(..., suspend=True)` and return
       HTTP 409 `personal_agent_not_running` so clients cleanly auto-wake.
    """
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "docker")
    monkeypatch.setattr(settings, "CLOUD_AGENT_IMAGE", DOCKER_IMAGE)
    monkeypatch.setattr(settings, "JWT_SECRET", "docker-e2e-secret-key-at-least-32-bytes")

    row = _make_personal_row(DOCKER_IMAGE)
    container = row["resource"]["resource_id"]
    generation = row["generation"]
    upgraded_tag = f"puppyone-cloud-agent:e2e-open-upgrade-{generation[:8]}"

    provider = DockerRuntimeProvider()
    host = WorkbenchChannel(row, purpose="lifecycle")
    try:
        await provider.allocate(host)
        row["resource"]["image_id"] = host.resource["image_id"]
        row["binding"]["artifact"] = host.resource["image_id"]
        _install_fake_codex(container)
        await asyncio.sleep(0.5)

        subprocess.run(["docker", "tag", DOCKER_IMAGE, upgraded_tag], check=True)
        monkeypatch.setattr(settings, "CLOUD_AGENT_IMAGE", upgraded_tag)

        state_box = {"row": row, "pause_calls": 0}

        def update_binding_and_resource(old_row, binding, resource):
            updated = {
                **old_row,
                "version": int(old_row["version"]) + 1,
                "binding": binding,
                "resource": resource,
            }
            state_box["row"] = updated
            return updated

        def lifecycle_claim(old_row, *, suspend=False):
            assert suspend is True
            return {"acquired": True, "workbench": dict(old_row)}

        fake_repo = SimpleNamespace(
            has_active_occupants=Mock(return_value=False),
            update_binding_and_resource=update_binding_and_resource,
            personal_agent=lambda u, p: state_box["row"],
            personal_agent_get=lambda u, p: state_box["row"] if p == row["project_id"] else None,
            get=lambda _id: None,
            activity=Mock(side_effect=lambda r, *_a, **_kw: r),
            lifecycle_claim=lifecycle_claim,
        )
        svc = WorkbenchService(
            Mock(),
            Mock(),
            Mock(),
            repository=fake_repo,
            authorization=Mock(),
            providers=lambda _name=None: DockerRuntimeProvider(),
        )
        svc.context = Mock(
            return_value=({"revision": {"version": 1}}, SimpleNamespace(org_id="org-1"))
        )
        svc.lifecycle.ready = Mock(side_effect=lambda _r: asyncio.sleep(0))

        async def fake_pause(target):
            state_box["pause_calls"] += 1
            state_box["row"] = {**target, "state": "paused"}

        svc.lifecycle.pause = fake_pause

        app = FastAPI()

        @app.exception_handler(WorkspaceError)
        async def _handle_ws_err(_req, exc: WorkspaceError):
            return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})

        app.include_router(workbench_router.router)
        app.include_router(agent_compute_router.router)
        app.include_router(agent_compute_router.legacy_router)
        app.state.workbench_service = svc
        app.dependency_overrides[workbench_router.get_workbench_service] = lambda: svc
        app.dependency_overrides[agent_compute_router.get_workbench_service] = lambda: svc
        app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(
            user_id="user-alice", role="authenticated"
        )

        port = _free_port()
        server = _LiveUvicornServer(app, port)
        server.start()
        try:
            base = f"http://127.0.0.1:{port}/api/v1/projects/{row['project_id']}/workbench/personal-agent"
            async with httpx.AsyncClient(trust_env=False, timeout=30.0) as http_client:
                # 1. `POST /personal-agent/open` leaves existing running container untouched (never deletes/upgrades it)
                original_artifact = state_box["row"]["binding"]["artifact"]
                opened = await http_client.post(f"{base}/open")
                assert opened.status_code == 200, opened.text
                assert opened.json()["personal_agent"]["state"] == "running"
                assert state_box["row"]["binding"]["artifact"] == original_artifact
                await asyncio.sleep(0.5)

                # 2. `GET /personal-agent/agents` sees the preserved `/home/node/.local/bin/codex`!
                discovered = await http_client.get(f"{base}/agents")
                assert discovered.status_code == 200, discovered.text
                codex = next(a for a in discovered.json()["agents"] if a["id"] == "codex")
                assert codex["installed"] is True

                # 3. Force-delete the Docker container behind the backend's back (`WorkerLost`)
                subprocess.run(["docker", "rm", "-f", container], check=True, stdout=subprocess.DEVNULL)

                # 3a. `GET /personal-agent/agents` catches WorkerLost, pauses row, returns 409 + stage!
                lost_discover = await http_client.get(f"{base}/agents")
                assert lost_discover.status_code == 409, lost_discover.text
                lost_discover_detail = lost_discover.json()["detail"]
                assert lost_discover_detail["code"] == "personal_agent_not_running"
                assert lost_discover_detail["stage"] == "connect_worker_lost"
                assert lost_discover_detail["retryable"] is True
                assert state_box["pause_calls"] == 1
                assert state_box["row"]["state"] == "paused"

                # 3b. Restore stale DB state="running" and verify `POST /personal-agent/exec/ticket`
                # ALSO catches WorkerLost, pauses the lost row, and returns 409 + stage!
                state_box["row"] = {**state_box["row"], "state": "running"}
                lost_ticket = await http_client.post(f"{base}/exec/ticket")
                assert lost_ticket.status_code == 409, lost_ticket.text
                lost_ticket_detail = lost_ticket.json()["detail"]
                assert lost_ticket_detail["code"] == "personal_agent_not_running"
                assert lost_ticket_detail["stage"] == "exec_probe_worker_lost"
                assert lost_ticket_detail["retryable"] is True
                assert state_box["pause_calls"] == 2
                assert state_box["row"]["state"] == "paused"
        finally:
            server.stop()
    finally:
        subprocess.run(
            ["docker", "rmi", "-f", upgraded_tag],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        await provider.aclose()
        _cleanup_docker(container, generation)


@pytest.mark.asyncio
async def test_real_docker_paused_personal_agent_resumes_without_replacing_on_rollout(monkeypatch):
    """Real Docker E2E guardrail proving image rollouts NEVER delete or replace
    an existing healthy Personal Agent container on open or resume:
    1. Start a real Docker container on `DOCKER_IMAGE`, install `codex` in `/home/node`,
       and pause it (`state='paused'`).
    2. Roll out a new image tag (`upgraded_tag`).
    3. `POST /personal-agent/open` enqueues `request_open` preserving the original binding.
    4. `agent-worker` (`WorkbenchLifecycle._resume_or_upgrade`) resumes the EXACT same
       container without calling `replace_compute`, preserving its pinned image and
       `/home/node/.local/bin/codex`, and subsequent `open_personal_agent` on the running
       VM leaves it untouched.
    """
    from src.platform.sandbox.errors import WorkspaceUnavailable

    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "docker")
    monkeypatch.setattr(settings, "CLOUD_AGENT_IMAGE", DOCKER_IMAGE)
    monkeypatch.setattr(settings, "JWT_SECRET", "docker-e2e-secret-key-at-least-32-bytes")

    row = _make_personal_row(DOCKER_IMAGE)
    container = row["resource"]["resource_id"]
    generation = row["generation"]
    upgraded_tag = f"puppyone-cloud-agent:e2e-worker-resume-{generation[:8]}"

    provider = DockerRuntimeProvider()
    host = WorkbenchChannel(row, purpose="lifecycle")
    try:
        await provider.allocate(host)
        original_image_id = host.resource["image_id"]
        row["resource"]["image_id"] = original_image_id
        row["binding"]["artifact"] = original_image_id
        _install_fake_codex(container)
        await provider.pause(host)
        row["state"] = "paused"

        subprocess.run(["docker", "tag", DOCKER_IMAGE, upgraded_tag], check=True)
        monkeypatch.setattr(settings, "CLOUD_AGENT_IMAGE", upgraded_tag)

        state_box = {"row": row, "open_requested": False}

        def request_open(current, binding, _revision, _pool, **_kw):
            assert binding == current["binding"], "request_open must preserve existing binding"
            state_box["open_requested"] = True
            updated = {
                **current,
                "state": "resuming",
                "open_requested": True,
                "operation_phase": "queued",
            }
            state_box["row"] = updated
            return updated

        fake_repo = SimpleNamespace(
            has_active_occupants=Mock(return_value=False),
            update_binding_and_resource=Mock(
                side_effect=AssertionError("resume must never mutate binding on existing machine")
            ),
            request_open=request_open,
            personal_agent=lambda _u, _p: state_box["row"],
            personal_agent_get=lambda _u, p: state_box["row"] if p == row["project_id"] else None,
            get=lambda _id: None,
            activity=Mock(side_effect=lambda r, *_a, **_kw: r),
        )

        class _NoReplaceDockerProvider(DockerRuntimeProvider):
            async def replace_compute(self, _host):
                raise AssertionError("existing healthy container must never be replaced automatically")

        api_svc = WorkbenchService(
            Mock(),
            Mock(),
            Mock(),
            repository=fake_repo,
            authorization=Mock(),
            providers=lambda _name=None: _NoReplaceDockerProvider(),
        )
        api_svc.context = Mock(
            return_value=({"workbench": None, "revision": {"version": 1}}, SimpleNamespace(org_id="org-1"))
        )

        # 1. Public `api` calls `open_personal_agent` on paused VM: enqueues open cleanly.
        queued = await api_svc.open_personal_agent("user-alice", row["project_id"])
        assert state_box["open_requested"] is True
        assert queued["state"] == "resuming"

        # 2. `agent-worker` resumes the exact existing Docker container without replacing it.
        worker_svc = WorkbenchService(
            Mock(),
            Mock(),
            Mock(),
            repository=fake_repo,
            authorization=Mock(),
            providers=lambda _name=None: _NoReplaceDockerProvider(),
        )
        worker_host = WorkbenchChannel(state_box["row"], purpose="lifecycle")
        try:
            resumed = await worker_svc.lifecycle._resume_or_upgrade(state_box["row"], worker_host)
        finally:
            await worker_host.close()

        assert resumed["binding"]["artifact"] == original_image_id
        assert resumed["resource"]["image_id"] == original_image_id
        assert worker_host.artifact == original_image_id
        fake_repo.update_binding_and_resource.assert_not_called()
        state_box["row"] = {**resumed, "state": "running", "open_requested": False}
        await asyncio.sleep(0.5)

        # 3. `api` discovers preserved `/home/node/.local/bin/codex` on the untouched container!
        discovered = await api_svc.personal_agent_control("user-alice", row["project_id"], "agent-discover")
        codex = next(a for a in discovered["agents"] if a["id"] == "codex")
        assert codex["installed"] is True

        # 4. Opening the running VM again leaves it untouched (zero replace_compute calls).
        opened_running = await api_svc.open_personal_agent("user-alice", row["project_id"])
        assert opened_running["state"] == "running"
    finally:
        subprocess.run(
            ["docker", "rmi", "-f", upgraded_tag],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        await provider.aclose()
        _cleanup_docker(container, generation)
