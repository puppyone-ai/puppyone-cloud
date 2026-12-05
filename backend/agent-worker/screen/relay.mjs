/** Bridge stdin/stdout to the Cloud Computer Screen's private VNC socket, byte for byte.
 *
 * Run by the provider over its authenticated transport (root, per viewer).
 * Lazily starts the screen supervisor on first entitled access (~1s), waits
 * for the private VNC socket, then bridges bytes without interpreting RFB.
 */
import { connect } from 'node:net';
import { VNC_SOCKET, ensureScreenRunning } from './supervisor.mjs';

try {
  await ensureScreenRunning({ timeoutMs: 20000 });
} catch {
  console.error('Screen is not available');
  process.exit(3);
}
const socket = connect(VNC_SOCKET);
socket.once('error', error => { console.error('Screen connection failed:', error.message); process.exit(4); });
socket.once('connect', () => {
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.once('close', () => process.exit(0));
process.stdin.once('end', () => socket.end());
