/**
 * Bridge stdin/stdout to the resident thin `execd` Unix socket, byte for byte.
 * Executed by the provider over SSH (`STREAM_COMMANDS["agent_exec"]`).
 */

import { connect } from 'node:net';
import { EXEC_SOCKET, ensureExecdRunning } from './supervisor.mjs';

try {
  await ensureExecdRunning({ timeoutMs: 10_000 });
} catch (err) {
  console.error('Personal agent execd unavailable:', err?.message || err);
  process.exit(3);
}

const socket = connect(EXEC_SOCKET);
socket.once('error', (error) => {
  console.error('Personal agent execd connection failed:', error.message);
  process.exit(4);
});
socket.once('connect', () => {
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.once('close', () => process.exit(0));
process.stdin.once('end', () => socket.end());
