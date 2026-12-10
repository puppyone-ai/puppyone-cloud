/**
 * Line-delimited JSON-RPC 2.0 peer over one exec process (Codex
 * `app-server`, Copilot `--acp`). The CLI may also call us (approvals,
 * permission requests); `onRequest` answers those.
 */
import type { ExecProcess } from './execProcess';

export interface RpcRequestMessage {
  id: number | string;
  method: string;
  params?: unknown;
}

export interface RpcNotification {
  method: string;
  params?: unknown;
}

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly data: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

export class JsonRpcPeer {
  private nextId = 1;
  private pending = new Map<number | string, Pending>();
  private process: ExecProcess | null = null;
  private closedError: Error | null = null;

  constructor(
    private readonly handlers: {
      onNotification: (message: RpcNotification) => void;
      onRequest: (message: RpcRequestMessage) => Promise<unknown> | unknown;
    },
  ) {}

  attach(process: ExecProcess) {
    this.process = process;
    void process.exited.then(exit => {
      const tail = process.stderrTail();
      this.failAll(
        new Error(exit.error ?? (tail || `process exited (code ${exit.code ?? 'unknown'})`)),
      );
    });
  }

  /** Feeds one stdout line from the process. */
  handleLine(line: string) {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const hasId = message.id !== undefined && message.id !== null;
    if (hasId && typeof message.method === 'string') {
      void this.answer(message as unknown as RpcRequestMessage);
      return;
    }
    if (hasId) {
      const pending = this.pending.get(message.id as number | string);
      if (!pending) return;
      this.pending.delete(message.id as number | string);
      if (message.error && typeof message.error === 'object') {
        const err = message.error as { message?: unknown; code?: unknown; data?: unknown };
        pending.reject(
          new RpcError(
            typeof err.message === 'string' ? err.message : 'JSON-RPC error',
            typeof err.code === 'number' ? err.code : null,
            err.data,
          ),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (typeof message.method === 'string') {
      this.handlers.onNotification({ method: message.method, params: message.params });
    }
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: value => resolve(value as T), reject });
      this.write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  notify(method: string, params?: unknown) {
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }

  private async answer(message: RpcRequestMessage) {
    try {
      const result = await this.handlers.onRequest(message);
      this.write({ jsonrpc: '2.0', id: message.id, result: result ?? null });
    } catch (error) {
      this.write({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  private write(frame: Record<string, unknown>) {
    this.process?.write(`${JSON.stringify(frame)}\n`);
  }

  private failAll(error: Error) {
    this.closedError = error;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}
