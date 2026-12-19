import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SharedMachineScreen } from '@/features/ade/screen/DrawerScreenPane';
import { AdeScreenRuntime } from '@/features/ade/screen/screenRuntime';
import type { AdeMachinePool } from '@/features/ade/store/machinePool';
import type { ComputeState, WorkbenchSandboxInfo } from '@/features/ade/types';

type MockEvents = {
  onConnected: (w: number, h: number) => void;
  onFrame?: (fb: { width: number; height: number; pixels: Uint8ClampedArray }) => void;
  onVideoFrame?: (video: HTMLVideoElement) => void;
  onDisconnected: (reason: string, beforeFrame: boolean) => void;
};

const mocks = vi.hoisted(() => ({
  ticket: vi.fn(),
  clients: [] as Array<{ target: string; sendCommand: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; events: MockEvents }>,
}));

class MockTransport {
  sendCommand = vi.fn();
  close = vi.fn();
  constructor(
    readonly target: string,
    _ticket: unknown,
    readonly events: MockEvents,
  ) {
    mocks.clients.push(this);
  }
}

vi.mock('@/features/ade/screen/rfbClient', () => ({
  requestScreenSession: mocks.ticket,
  buildScreenWebSocketUrl: (id: string) => `rfb:${id}`,
  get RfbWebSocketClient() {
    return MockTransport;
  },
}));
vi.mock('@/features/ade/screen/webrtcClient', () => ({
  offersWebRtc: (t: { transports?: string[] }) => Boolean(t?.transports?.includes('webrtc')),
  get WebRtcScreenClient() {
    return MockTransport;
  },
}));
vi.mock('@/features/workspace/navigation', () => ({ useOptionalWorkspaceNavigation: () => null }));

const liveG1: ComputeState = { status: 'live', workbenchId: 'vm-b', generation: 'g1' };
const liveG2: ComputeState = { status: 'live', workbenchId: 'vm-b', generation: 'g2' };
const validFrame = () => ({ width: 4, height: 3, pixels: new Uint8ClampedArray(4 * 3 * 4).fill(200) });

const poolState: {
  agentCompute: Record<string, ComputeState>;
  sandbox: Record<string, WorkbenchSandboxInfo | null>;
} = {
  agentCompute: {},
  sandbox: {},
};

const spaceAccessByProject: Record<string, { orgId: string; spaceName: string; isSpaceOwner: boolean | null }> = {
  B: { orgId: 'org-y', spaceName: 'Space Y', isSpaceOwner: true },
  E: { orgId: 'org-y', spaceName: 'Space Y', isSpaceOwner: false },
};

const poolMock = {
  peekWorkbench: vi.fn(async () => {}),
  peekAgentCompute: vi.fn(async () => {}),
  wakeForScreen: vi.fn(async () => null),
  checkScreenAccess: vi.fn(async () => true),
  updateSandboxSettings: vi.fn(async () => {}),
  getSnapshot: () => poolState,
};

let sharedScreen: AdeScreenRuntime;

const runtimeMock = {
  pool: poolMock,
  poolState,
  get screen() {
    return sharedScreen;
  },
  userId: 'u1',
  getMachineSummary: () => ({ count: 0, mark: null, running: 0, waiting: 0, failed: 0, unread: 0 }),
  getSpaceAccess: (id: string) =>
    spaceAccessByProject[id] ?? { orgId: 'org-x', spaceName: 'Space X', isSpaceOwner: true },
};

vi.mock('@/features/ade/store/adeRuntime', () => ({ useAdeRuntime: () => runtimeMock }));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.clients.length = 0;
  poolState.agentCompute = {};
  poolState.sandbox = {};
  mocks.ticket.mockResolvedValue({ transports: ['vnc'] });
  sharedScreen = new AdeScreenRuntime(poolMock as unknown as AdeMachinePool, 'u1');
});

afterEach(() => {
  sharedScreen.dispose();
  cleanup();
});

describe('SharedMachineScreen continuity, first-frame safety, resize and billing (S02–S13 / B01–B04)', () => {
  it('S02 / S12: keeps one live stream across Home <-> Drawer handoff and idempotent takeover without extra tickets', async () => {
    poolState.agentCompute.B = liveG1;
    const { container, rerender } = render(<SharedMachineScreen projectId="B" hostKind="home" />);
    await waitFor(() => expect(mocks.clients).toHaveLength(1));
    const rfb = mocks.clients[0]!;

    // Transport open alone does NOT allow takeover before a valid frame arrives (S12 / S13).
    act(() => rfb.events.onConnected(1024, 768));
    expect((screen.getByRole('button', { name: 'Take control' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Screenshot' }) as HTMLButtonElement).disabled).toBe(true);

    // Valid frame transitions to connected + enables control and screenshot.
    act(() => rfb.events.onFrame?.(validFrame()));
    const toolbarTakeControl = () =>
      container.querySelector('.ade-screen-toolbar [aria-label="Take control"]') as HTMLButtonElement;
    expect(toolbarTakeControl().disabled).toBe(false);

    // Takeover -> repeat takeover -> release -> takeover: 0 extra tickets, release lives in bottom toolbar.
    fireEvent.click(toolbarTakeControl());
    expect(container.querySelector('.ade-screen-viewport')?.getAttribute('data-interactive')).toBe('true');
    expect(container.querySelector('.ade-screen-toolbar [aria-label="Release control"]')).not.toBeNull();
    expect(sharedScreen.takeControl()).toBe(true);
    expect(mocks.ticket).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Release control' }));
    expect(container.querySelector('.ade-screen-viewport')?.getAttribute('data-interactive')).toBe('false');

    // Move same live machine B from Home host to single-computer Drawer host: ZERO reconnect / ticket.
    rerender(<SharedMachineScreen projectId="B" hostKind="drawer" />);
    expect(mocks.ticket).toHaveBeenCalledTimes(1);
    expect(mocks.clients).toHaveLength(1);
    expect(rfb.close).not.toHaveBeenCalled();
  });

  it('S10: fullscreen toggle sends 0 remote resize commands; explicit preset sends 1 and persists across fullscreen', async () => {
    poolState.agentCompute.B = liveG1;
    render(<SharedMachineScreen projectId="B" hostKind="home" />);
    await waitFor(() => expect(mocks.clients).toHaveLength(1));
    const rfb = mocks.clients[0]!;
    act(() => {
      rfb.events.onConnected(1024, 768);
      rfb.events.onFrame?.(validFrame());
    });

    // Enter & exit fullscreen -> 0 resize commands!
    fireEvent.click(screen.getByRole('button', { name: 'Expand screen' }));
    expect(screen.getByRole('button', { name: 'Exit fullscreen' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Exit fullscreen' }));
    expect(rfb.sendCommand).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'resize' }));

    // Explicitly pick 1920 x 1080 -> 1 resize command, kept across fullscreen toggles.
    fireEvent.click(screen.getByRole('button', { name: 'Display options' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /1920 × 1080/ }));
    expect(rfb.sendCommand).toHaveBeenCalledWith({ kind: 'resize', width: 1920, height: 1080 });
    rfb.sendCommand.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Expand screen' }));
    fireEvent.click(screen.getByRole('button', { name: 'Exit fullscreen' }));
    expect(rfb.sendCommand).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'resize' }));
    expect(sharedScreen.getSnapshot().requestedRes).toEqual([1920, 1080]);
  });

  it('S13 / S04: reconnect releases held input first, rejects malformed frames, stays read-only on resume, and clears on generation change', async () => {
    poolState.agentCompute.B = liveG1;
    const { container } = render(<SharedMachineScreen projectId="B" hostKind="home" />);
    await waitFor(() => expect(mocks.clients).toHaveLength(1));
    const c1 = mocks.clients[0]!;
    act(() => {
      c1.events.onConnected(1024, 768);
      c1.events.onFrame?.(validFrame());
    });

    fireEvent.click(container.querySelector('.ade-screen-toolbar [aria-label="Take control"]')!);
    fireEvent.keyDown(container.querySelector('.ade-screen-viewport')!, { key: 'a', code: 'KeyA', shiftKey: true });

    // Trigger reconnect: must release held keys before closing c1.
    act(() => sharedScreen.reconnect());
    expect(c1.sendCommand).toHaveBeenCalledWith({ kind: 'key', down: false, keysym: 97 });
    expect(c1.sendCommand.mock.invocationCallOrder.at(-1)!).toBeLessThan(c1.close.mock.invocationCallOrder[0]!);
    expect(sharedScreen.getSnapshot().interactive).toBe(false);
    expect(sharedScreen.getSnapshot().hasRetainedPicture).toBe(true);
    expect(screen.getByText('Reconnecting…')).toBeTruthy();

    await waitFor(() => expect(mocks.clients).toHaveLength(2));
    const c2 = mocks.clients[1]!;

    // Malformed / empty frame is ignored: still not live, control & screenshot stay disabled.
    act(() => {
      c2.events.onConnected(1024, 768);
      c2.events.onFrame?.({ width: 0, height: 0, pixels: new Uint8ClampedArray(0) });
      c2.events.onFrame?.({ width: 4, height: 4, pixels: new Uint8ClampedArray(4) });
    });
    expect(sharedScreen.getSnapshot().hasLiveFrame).toBe(false);
    expect(sharedScreen.takeControl()).toBe(false);
    expect(await sharedScreen.copyScreenshot()).toBe(false);

    // Valid frame arrives: live again, but does NOT auto-restore control!
    act(() => c2.events.onFrame?.(validFrame()));
    expect(sharedScreen.getSnapshot().hasLiveFrame).toBe(true);
    expect(sharedScreen.getSnapshot().interactive).toBe(false);

    // VM generation changes B/g1 -> B/g2: tears down c2 and starts fresh c3.
    poolState.agentCompute.B = liveG2;
    act(() => sharedScreen.reconcileTarget());
    expect(c2.close).toHaveBeenCalled();
    await waitFor(() => expect(mocks.clients).toHaveLength(3));
  });

  it('S08 / S09: ignores clicks outside aspect-fit picture, releases drag-outside mouseup cleanly, and never fakes screenshot copy', async () => {
    poolState.agentCompute.B = liveG1;
    const { container } = render(<SharedMachineScreen projectId="B" hostKind="home" />);
    await waitFor(() => expect(mocks.clients).toHaveLength(1));
    const rfb = mocks.clients[0]!;
    act(() => {
      rfb.events.onConnected(1024, 768);
      rfb.events.onFrame?.(validFrame());
    });
    fireEvent.click(container.querySelector('.ade-screen-toolbar [aria-label="Take control"]')!);

    const viewport = container.querySelector('.ade-screen-viewport') as HTMLElement;
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
      left: 0, top: 0, width: 1600, height: 900, right: 1600, bottom: 900, x: 0, y: 0, toJSON: () => ({}),
    });
    rfb.sendCommand.mockClear();

    // Letterbox click (x=20 in 1600x900 with 4:3 frame) must be ignored completely (0 commands).
    fireEvent.mouseDown(viewport, { clientX: 20, clientY: 450, button: 0 });
    expect(rfb.sendCommand).not.toHaveBeenCalled();

    // Click inside picture (center 800,450 -> [2, 2] on 4x3 frame), then release outside viewport -> sends mask:0 release.
    fireEvent.mouseDown(viewport, { clientX: 800, clientY: 450, button: 0 });
    expect(rfb.sendCommand).toHaveBeenCalledWith({ kind: 'pointer', mask: 1, x: 2, y: 2 });
    fireEvent.mouseUp(window, { clientX: 20, clientY: 450, button: 0 });
    expect(rfb.sendCommand).toHaveBeenLastCalledWith({ kind: 'pointer', mask: 0, x: 2, y: 2 });

    // Clipboard failure never fakes "Copied" (S09).
    const ok = await sharedScreen.copyScreenshot();
    expect(ok).toBe(false);
    expect(screen.queryByText('Copied')).toBeNull();
  });

  it('B01 / B02 / B04: distinguishes owner vs member paid-seat guidance, never mentions top-up, and separates 503 unavailability', async () => {
    // Non-owner in Space Y with desktop_entitled=false: NO owner-only manage CTA, NO "top up" copy.
    poolState.sandbox.E = { desktop_entitled: false, features: [] };
    const { rerender } = render(<SharedMachineScreen projectId="E" hostKind="home" />);
    expect(screen.getByText('Upgrade to unlock Cloud Screen')).toBeTruthy();
    expect(screen.getByText('Contact space owner')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Manage plan/i })).toBeNull();
    expect(document.body.textContent).not.toMatch(/top up|credit top-up|充值/i);

    // Owner in Space Y sees Manage plan in Desktop + passive Check again.
    poolState.sandbox.B = { desktop_entitled: false, features: [] };
    rerender(<SharedMachineScreen projectId="B" hostKind="home" />);
    expect(screen.getByRole('button', { name: 'Manage plan in Desktop' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy();

    // 503 entitlement_unavailable shows retry check WITHOUT upgrade prompt.
    poolState.sandbox.B = { desktop_entitled: true, features: [{ id: 'screen_stream', installed: true, enabled: true }] };
    poolState.agentCompute.B = liveG1;
    mocks.ticket.mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { detail: { code: 'desktop_entitlement_unavailable' } }),
    );
    rerender(<SharedMachineScreen projectId="B" hostKind="home" />);
    expect(await screen.findByText('Could not verify Cloud Screen access. Please try again.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Manage plan in Desktop' })).toBeNull();
  });

  it('S07 / P02: remembers in-memory still without persisting to storage, clears on sleep, and keeps peak active clients <= 1 across 20 switches', async () => {
    const origGetCtx = HTMLCanvasElement.prototype.getContext;
    const origToDataUrl = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      putImageData: vi.fn(),
      drawImage: vi.fn(),
      clearRect: vi.fn(),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = vi.fn(() => 'data:image/jpeg;base64,FAKE_B_STILL');

    try {
      poolState.agentCompute.B = liveG1;
      poolState.agentCompute.C = { status: 'live', workbenchId: 'vm-c', generation: 'g1' };
      const { rerender, unmount } = render(<SharedMachineScreen projectId="B" hostKind="home" />);
      await waitFor(() => expect(mocks.clients).toHaveLength(1));
      act(() => {
        mocks.clients[0]!.events.onConnected(1024, 768);
        mocks.clients[0]!.events.onFrame?.(validFrame());
      });

      // Switch to C -> remembers in-memory still for B; nothing written to storage.
      rerender(<SharedMachineScreen projectId="C" hostKind="home" />);
      expect(sharedScreen.getSnapshot().seen.B?.dataUrl).toBe('data:image/jpeg;base64,FAKE_B_STILL');
      expect(window.localStorage.length).toBe(0);
      expect(window.sessionStorage.length).toBe(0);

      // 20 rapid switches between B and C: peak active (unclosed) transports <= 1!
      for (let i = 0; i < 20; i += 1) {
        rerender(<SharedMachineScreen projectId={i % 2 === 0 ? 'B' : 'C'} hostKind="home" />);
        const openClients = mocks.clients.filter(c => c.close.mock.calls.length === 0).length;
        expect(openClients).toBeLessThanOrEqual(1);
      }

      // Sleeping display forgets still; dispose leaves 0 open clients.
      act(() => sharedScreen.sleepDisplay());
      await new Promise(resolve => setTimeout(resolve, 210));
      expect(sharedScreen.getSnapshot().seen[sharedScreen.getSnapshot().targetProjectId ?? '']).toBeUndefined();
      unmount();
      sharedScreen.dispose();
      expect(mocks.clients.filter(c => c.close.mock.calls.length === 0)).toHaveLength(0);
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetCtx;
      HTMLCanvasElement.prototype.toDataURL = origToDataUrl;
    }
  });
});
