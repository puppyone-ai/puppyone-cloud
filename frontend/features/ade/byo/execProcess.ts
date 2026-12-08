/**
 * One CLI process inside the caller's Personal Agent VM, driven over the
 * Control Plane's `execd` bridge (`/agent-compute/exec/stream`).
 *
 * Mirrors the desktop transport `agent/transports/remote_process.rs`:
 * a single-use ticket rides in `Sec-WebSocket-Protocol`, then NDJSON frames
 * `proc.spawn` → `proc.spawned`, `proc.stdout`/`proc.stderr` (base64) →
 * `proc.exit`; we write with `proc.stdin` and end with `proc.stop`.
 */
import { API_BASE_URL } from '@/config/api';
import type { ExecTicket } from './api';

export interface ExecExit {
  code: number | null;
  signal: string | null;
  /** Set when the socket or execd refused/ended the process abnormally. */
  error: string | null;
}

export interface ExecProcess {
  /** Writes text to the process stdin. */
  write(text: string): void;
  /** Ends stdin (EOF). */
  closeStdin(): void;
  /** Asks execd to stop the process (SIGTERM, or SIGKILL when `force`). */
  stop(force?: boolean): void;
  /** Resolves once the process has exited or the stream closed. */
  readonly exited: Promise<ExecExit>;
  /** Last stderr lines, for error messages. */
  stderrTail(): string;
  /** Closes the socket. */
  dispose(): void;
}

export interface ExecSpawnSpec {
  binary: string;
  args: string[];
  /** Called for every complete stdout line (UTF-8, without the newline). */
  onLine: (line: string) => void;
  cwdMode?: 'workspace' | 'home';
}

export type WebSocketFactory = (url: string, protocols: string[]) => WebSocket;

const defaultFactory: WebSocketFactory = (url, protocols) => new WebSocket(url, protocols);

export function execStreamUrl(projectId: string): string {
  const base = API_BASE_URL.replace(/\/+$/, '');
  const wsBase = base.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  return `${wsBase}/api/v1/projects/${encodeURIComponent(projectId)}/agent-compute/exec/stream`;
}

/** Splits a byte stream into UTF-8 lines across chunk boundaries. */
export class LineDecoder {
  private decoder = new TextDecoder('utf-8');
  private buffer = '';

  constructor(private readonly onLine: (line: string) => void) {}

  pushBase64(data: string) {
    const raw = atob(data);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    this.pushText(this.decoder.decode(bytes, { stream: true }));
  }

  pushText(chunk: string) {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index !== -1) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim()) this.onLine(line);
      index = this.buffer.indexOf('\n');
    }
  }

  flush() {
    const rest = (this.buffer + this.decoder.decode()).trim();
    this.buffer = '';
    if (rest) this.onLine(rest);
  }
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

const MAX_STDERR = 4_000;

function parseFrame(line: string): Record<string, unknown> | null {
  if (!line.trim()) return null;
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function appendStderr(current: string, base64: string): string {
  try {
    return (current + atob(base64)).slice(-MAX_STDERR);
  } catch {
    return current;
  }
}

function exitOf(frame: Record<string, unknown>): ExecExit {
  return {
    code: typeof frame.code === 'number' ? frame.code : null,
    signal: typeof frame.signal === 'string' ? frame.signal : null,
    error: null,
  };
}

function frameErrorMessage(frame: Record<string, unknown>): string {
  if (typeof frame.message === 'string' && frame.message) return frame.message;
  if (typeof frame.code === 'string' && frame.code) return frame.code;
  return 'execd error';
}

/**
 * Opens the exec socket with `ticket` and spawns `spec` in the VM. Resolves
 * once execd acknowledged the spawn; rejects when the socket or spawn fails.
 */
export function spawnExecProcess(
  projectId: string,
  ticket: ExecTicket,
  spec: ExecSpawnSpec,
  factory: WebSocketFactory = defaultFactory,
): Promise<ExecProcess> {
  const procId = `web-${crypto.randomUUID()}`;
  const spawnReq = `spawn-${crypto.randomUUID()}`;
  const socket = factory(execStreamUrl(projectId), [
    ticket.protocol,
    `${ticket.ticketProtocolPrefix}${ticket.ticket}`,
  ]);
  const stdout = new LineDecoder(spec.onLine);
  let stderr = '';
  let spawned = false;
  let finished = false;
  let resolveExit!: (exit: ExecExit) => void;
  const exited = new Promise<ExecExit>(resolve => {
    resolveExit = resolve;
  });

  const finish = (exit: ExecExit) => {
    if (finished) return;
    finished = true;
    stdout.flush();
    resolveExit(exit);
    try {
      socket.close();
    } catch {
      // already closed
    }
  };

  const send = (frame: Record<string, unknown>) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(frame));
  };

  const handle: ExecProcess = {
    write: textChunk => {
      if (!textChunk) return;
      send({ type: 'proc.stdin', proc_id: procId, encoding: 'base64', data: utf8ToBase64(textChunk) });
    },
    closeStdin: () => send({ type: 'proc.stdin', proc_id: procId, eof: true }),
    stop: force => send({ type: 'proc.stop', proc_id: procId, force: force === true }),
    exited,
    stderrTail: () => stderr.trim(),
    dispose: () => finish({ code: null, signal: null, error: null }),
  };

  return new Promise<ExecProcess>((resolve, reject) => {
    socket.onopen = () => {
      send({
        type: 'proc.spawn',
        req_id: spawnReq,
        proc_id: procId,
        binary: spec.binary,
        args: spec.args,
        ...(spec.cwdMode ? { cwd_mode: spec.cwdMode } : {}),
      });
    };
    const onFrame = (frame: Record<string, unknown>) => {
      switch (frame.type) {
        case 'proc.spawned':
          if (!spawned) {
            spawned = true;
            resolve(handle);
          }
          break;
        case 'proc.stdout':
          if (typeof frame.data === 'string') stdout.pushBase64(frame.data);
          break;
        case 'proc.stderr':
          if (typeof frame.data === 'string') stderr = appendStderr(stderr, frame.data);
          break;
        case 'proc.exit':
          finish(exitOf(frame));
          break;
        case 'error': {
          const message = frameErrorMessage(frame);
          if (!spawned) {
            finish({ code: null, signal: null, error: message });
            reject(new Error(message));
          } else if (frame.code !== 'proc_not_writable') {
            stderr = `${stderr}\n${message}`.slice(-MAX_STDERR);
          }
          break;
        }
        default:
          break;
      }
    };
    socket.onmessage = event => {
      const raw = typeof event.data === 'string' ? event.data : '';
      for (const line of raw.split('\n')) {
        const frame = parseFrame(line);
        if (frame) onFrame(frame);
      }
    };
    socket.onerror = () => {
      if (!spawned) reject(new Error('stream_connect_failed'));
    };
    socket.onclose = event => {
      const error = finished || event.code === 1000 ? null : `stream_closed_${event.code}`;
      if (!spawned) reject(new Error(error ?? 'stream_connect_failed'));
      finish({ code: null, signal: null, error: error ?? 'stream_closed' });
    };
  });
}
