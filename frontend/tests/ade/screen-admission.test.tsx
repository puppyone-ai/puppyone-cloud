import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DrawerScreenPane } from '@/features/ade/screen/DrawerScreenPane';
import type { ComputeState } from '@/features/ade/types';

const ticket = vi.hoisted(() => vi.fn());
const pool = { peekWorkbench: vi.fn(), peekAgentCompute: vi.fn(), wakeForScreen: vi.fn() };
const live = { status: 'live' as const, workbenchId: 'vm', generation: '1' };
const agentCompute: Record<string, ComputeState> = {};
const runtime = { pool, poolState: { compute: { a: live }, agentCompute, sandbox: {} }, getMachineSummary: () => ({ running: 0 }) };
vi.mock('@/features/ade/store/adeRuntime', () => ({ useAdeRuntime: () => runtime }));
vi.mock('@/features/workspace/navigation', () => ({ useOptionalWorkspaceNavigation: () => null }));

type Events = {
  onConnected: (w: number, h: number) => void;
  onFrame?: (fb: { width: number; height: number; pixels: Uint8ClampedArray }) => void;
  onDisconnected: (reason: string, beforeFrame: boolean) => void;
};
const clients: Transport[] = [];
class Transport {
  sendCommand = vi.fn();
  close = vi.fn();
  constructor(readonly target: string, _ticket: unknown, readonly events: Events) { clients.push(this); }
}
vi.mock('@/features/ade/screen/rfbClient', () => ({
  requestScreenSession: ticket, buildScreenWebSocketUrl: (id: string) => `rfb:${id}`,
  get RfbWebSocketClient() { return Transport; },
}));
vi.mock('@/features/ade/screen/webrtcClient', () => ({ offersWebRtc: () => true, get WebRtcScreenClient() { return Transport; } }));

beforeEach(() => {
  vi.clearAllMocks();
  clients.length = 0;
  for (const id of Object.keys(agentCompute)) delete agentCompute[id];
  ticket.mockResolvedValue({});
  pool.wakeForScreen.mockResolvedValue(null);
});
afterEach(cleanup);

it('does not use a running file workspace as permission to open a Screen ticket', async () => {
  const { rerender } = render(<DrawerScreenPane projectId="a" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Wake it' }));
  expect(pool.wakeForScreen).toHaveBeenCalledExactlyOnceWith('a');
  agentCompute.a = { status: 'failed', message: 'Hours exhausted', retryable: false };
  rerender(<DrawerScreenPane projectId="a" />);
  expect(await screen.findByText('Hours exhausted')).toBeTruthy();
  expect(ticket).not.toHaveBeenCalled();
});

it('does not keep retrying a forbidden Screen ticket or turn it into a transport failure', async () => {
  agentCompute.a = live;
  ticket.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }));
  render(<DrawerScreenPane projectId="a" />);
  expect(await screen.findByText(/permission to start/)).toBeTruthy();
  expect(ticket).toHaveBeenCalledOnce();
  expect(pool.wakeForScreen).not.toHaveBeenCalled();
});

it('releases held keys before closing, ignores stale callbacks and resets WebRTC preference per machine', async () => {
  agentCompute.a = agentCompute.b = live;
  const { container, rerender } = render(<DrawerScreenPane projectId="a" />);
  await waitFor(() => expect(clients).toHaveLength(1));
  act(() => clients[0]!.events.onDisconnected('no video', true));
  await waitFor(() => expect(clients[1]?.target).toBe('rfb:a'));
  const rfb = clients[1]!;
  act(() => {
    rfb.events.onConnected(800, 600);
    rfb.events.onFrame?.({ width: 2, height: 2, pixels: new Uint8ClampedArray(2 * 2 * 4) });
  });
  fireEvent.click(container.querySelector('.ade-screen-hover-veil button')!);
  fireEvent.keyDown(container.querySelector('.ade-screen-viewport')!, { key: 'a', code: 'KeyA' });
  rerender(<DrawerScreenPane projectId="b" />);
  expect(rfb.sendCommand).toHaveBeenCalledWith({ kind: 'key', down: false, keysym: 97 });
  expect(rfb.sendCommand.mock.invocationCallOrder.at(-1)).toBeLessThan(rfb.close.mock.invocationCallOrder[0]!);
  await waitFor(() => expect(clients[2]?.target).toBe('b'));
  act(() => {
    rfb.events.onConnected(300, 400);
    rfb.events.onFrame?.({ width: 2, height: 2, pixels: new Uint8ClampedArray(2 * 2 * 4) });
    rfb.events.onDisconnected('late', false);
  });
  expect(container.querySelector('.ade-screen-viewport')?.getAttribute('data-interactive')).toBe('false');
  expect(screen.getByText('Connecting this computer…')).toBeTruthy();
  expect(clients[2]!.close).not.toHaveBeenCalled();
});
