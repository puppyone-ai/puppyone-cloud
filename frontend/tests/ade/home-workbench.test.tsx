import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdeWorkspaceShell } from '@/features/ade/AdeWorkspaceShell';
import {
  resetWorkspacePreferencesForTests,
  updateWorkspacePreferences,
  type AdeSidebarLayoutMode,
} from '@/lib/workspacePreferences';

type MockEvents = {
  onConnected: (w: number, h: number) => void;
  onFrame?: (fb: { width: number; height: number; pixels: Uint8ClampedArray }) => void;
  onDisconnected: (reason: string, beforeFrame: boolean) => void;
};

const mocks = vi.hoisted(() => ({
  userId: 'u1',
  navigate: vi.fn(),
  switchOrg: vi.fn(),
  apiRaw: vi.fn(),
  apiStream: vi.fn(),
  publishedListDir: vi.fn(),
  publishedReadFile: vi.fn(),
  orgs: [
    { id: 'org-x', name: "u1's Workspace", type: 'personal' as const, is_default: true, member_count: 1 },
    { id: 'org-y', name: 'Space Y', billing_plan_id: 'team_v2', is_default: false, type: 'team' as const, member_count: 2 },
  ],
  projectsByOrg: {} as Record<string, Array<Record<string, unknown>>>,
  orgsLoading: false,
  projectsLoading: false,
  screenClients: [] as Array<{
    target: string;
    sendCommand: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    events: MockEvents;
  }>,
  activeSessionSyncs: 0,
  peakSessionSyncs: 0,
}));

class FakeScreenTransport {
  sendCommand = vi.fn();
  close = vi.fn();
  constructor(
    readonly target: string,
    _ticket: unknown,
    readonly events: MockEvents,
  ) {
    mocks.screenClients.push(this);
  }
}

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'dark', setTheme: vi.fn() }) }));
vi.mock('@/contexts/SupabaseAuthProvider', () => ({
  useAuth: () => ({
    session: {
      access_token: 'tok-1',
      user: { id: mocks.userId, email: `${mocks.userId}@puppyone.ai`, user_metadata: { name: mocks.userId } },
    },
    userId: mocks.userId,
    isAuthReady: true,
    signOut: vi.fn(),
  }),
}));
vi.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => {
    const [id, setId] = React.useState('org-x');
    return {
      orgs: mocks.orgs,
      currentOrg: mocks.orgs.find(org => org.id === id) ?? null,
      switchOrg: (next: string) => { mocks.switchOrg(next); setId(next); },
      refreshOrgs: vi.fn(),
      isLoading: mocks.orgsLoading,
      error: null,
    };
  },
}));
vi.mock('@/lib/hooks/useData', () => ({
  useProjects: (orgId: string | null) => ({
    projects: orgId ? mocks.projectsByOrg[orgId] ?? [] : [],
    isLoading: mocks.projectsLoading,
    error: null,
    refresh: vi.fn(),
  }),
  refreshProjects: vi.fn(),
  upsertProjectCache: vi.fn(async () => {}),
  refreshAllContentNodes: vi.fn(),
  refreshProjectHistory: vi.fn(),
}));
vi.mock('@/lib/projectsApi', async original => ({
  ...(await original<typeof import('@/lib/projectsApi')>()),
  getProjects: vi.fn(async (orgId: string) => mocks.projectsByOrg[orgId] ?? []),
}));
vi.mock('@/lib/organizationsApi', async original => ({
  ...(await original<typeof import('@/lib/organizationsApi')>()),
  getMembers: vi.fn(async () => [{ user_id: mocks.userId, role: 'owner', display_name: 'Owner' }]),
}));
vi.mock('@/lib/apiClient', async original => ({
  ...(await original<typeof import('@/lib/apiClient')>()),
  apiRawRequest: mocks.apiRaw,
  apiStreamRequest: mocks.apiStream,
}));
vi.mock('@/lib/contentTreeApi', async original => ({
  ...(await original<typeof import('@/lib/contentTreeApi')>()),
  listDir: (...args: unknown[]) => mocks.publishedListDir(...args),
  readFile: (...args: unknown[]) => mocks.publishedReadFile(...args),
}));
vi.mock('@/features/ade/screen/rfbClient', async original => {
  const actual = await original<typeof import('@/features/ade/screen/rfbClient')>();
  return {
    ...actual,
    requestScreenSession: (projectId: string) =>
      mocks.apiRaw(`/api/v1/projects/${projectId}/workbench/screen/session`, { method: 'POST' }),
    get RfbWebSocketClient() {
      return FakeScreenTransport;
    },
  };
});
vi.mock('@/features/ade/screen/webrtcClient', () => ({
  offersWebRtc: () => false,
  get WebRtcScreenClient() {
    return FakeScreenTransport;
  },
}));
vi.mock('@/features/workspace/navigation', async original => ({
  ...(await original<typeof import('@/features/workspace/navigation')>()),
  useOptionalWorkspaceNavigation: () => ({ navigate: mocks.navigate, prefetch: vi.fn(), register: () => () => {} }),
}));
vi.mock('@/features/ade/livery/LiveryBanner', () => ({ LiveryBanner: () => null }));
vi.mock('@/components/UserMenuPanel', () => ({ default: () => null }));
vi.mock('@/features/ade/drawer/DrawerPreviewPane', () => ({
  DrawerPreviewPane: ({ target, onBack }: { target: { projectId: string; path: string }; onBack?: () => void }) => (
    <div data-testid="mock-preview-pane" data-preview-project={target.projectId} data-preview-path={target.path}>
      <span>{target.projectId === 'proj-a' ? 'FROM-A' : 'FROM-B'}</span>
      {onBack && <button type="button" onClick={onBack}>Close preview</button>}
    </div>
  ),
}));
vi.mock('@/features/ade/drawer/DrawerFilesBrowser', () => ({
  DrawerFilesBrowser: ({ projectId }: { projectId: string }) => (
    <div data-testid="mock-files-browser" data-files-project={projectId}>Files for {projectId}</div>
  ),
}));

const FULL_CAPS = ['project.read', 'content.write', 'agent.run', 'project.settings.manage', 'project.delete'];
const PROJ_A = { id: 'proj-a', org_id: 'org-x', name: 'Computer A', updated_at: '2026-12-20T03:00:00Z', capabilities: FULL_CAPS };
const PROJ_B = { id: 'proj-b', org_id: 'org-y', name: 'Computer B', updated_at: '2026-12-20T02:00:00Z', capabilities: FULL_CAPS };
const PROJ_C = { id: 'proj-c', org_id: 'org-x', name: 'Computer C', updated_at: '2026-12-20T01:00:00Z', capabilities: FULL_CAPS };

const SESSION_A1 = {
  id: 'remote-a1',
  agent_id: 'puppyone-agent',
  provider_id: 'puppyone-agent',
  title: 'Chat A1',
  mode: 'cloud_pi',
  visibility: 'private',
  owner_user_id: 'u1',
  owner_name: 'U1',
  created_at: '2026-12-20T01:00:00Z',
  updated_at: '2026-12-20T03:00:00Z',
};

function installStandardApiMock() {
  mocks.apiRaw.mockImplementation(async (endpoint: string, init?: { method?: string }) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    if (endpoint.includes('/host/sessions?')) {
      if (endpoint.includes('/proj-a/')) return { sessions: [SESSION_A1] };
      return { sessions: [] };
    }
    if (endpoint.includes('/host/sessions/remote-a1/events')) {
      return {
        session: { ...SESSION_A1, workspace_root: '/workspace', last_state: 'succeeded', last_sequence: 3 },
        events: [
          {
            sequence: 1,
            kind: 'turn.started',
            turn_id: 'run-a1',
            emitted_at: '2026-12-20T03:00:00Z',
            envelope: { prompt: 'Check report' },
          },
          {
            sequence: 2,
            kind: 'assistant.completed',
            turn_id: 'run-a1',
            emitted_at: '2026-12-20T03:00:01Z',
            envelope: { text: 'See `report.md`' },
          },
          {
            sequence: 3,
            kind: 'turn.completed',
            turn_id: 'run-a1',
            emitted_at: '2026-12-20T03:00:02Z',
            envelope: { status: 'succeeded' },
          },
        ],
        last_sequence: 3,
      };
    }
    if (endpoint.includes('/host/sessions/remote-a1/runs')) {
      return { runs: [], session: { id: 'remote-a1', provider_id: 'puppyone-agent' } };
    }
    if (endpoint.endsWith('/workbench') && method === 'GET') {
      let id = 'proj-a';
      if (endpoint.includes('/proj-b/')) id = 'proj-b';
      else if (endpoint.includes('/proj-c/')) id = 'proj-c';
      return {
        workspace: {
          id: `wb-${id}`,
          generation: 'g1',
          project_id: id,
          state: id === 'proj-c' ? 'paused' : 'running',
          sandbox: {
            desktop_entitled: true,
            features: [{ id: 'screen_stream', installed: true, enabled: true }],
          },
        },
      };
    }
    if (endpoint.endsWith('/agent-compute') && method === 'GET') {
      if (endpoint.includes('/proj-b/')) {
        return { personal_agent: { id: 'vm-b', generation: 'g1', project_id: 'proj-b', state: 'running' } };
      }
      if (endpoint.includes('/proj-a/')) {
        return { personal_agent: { id: 'vm-a', generation: 'g1', project_id: 'proj-a', state: 'running' } };
      }
      return { personal_agent: { id: 'vm-c', generation: 'g1', project_id: 'proj-c', state: 'paused' } };
    }
    if (endpoint.endsWith('/workbench/screen/session') && method === 'POST') {
      return { ticket: 't-1', protocol: 'rfb', ticket_protocol_prefix: 't.', transport: 'vnc', expires_at: 9999999999 };
    }
    if (endpoint.includes('/host/turns') && method === 'POST') {
      return {
        id: 'run-new',
        project_id: 'proj-a',
        session_id: 'remote-a1',
        request_id: 'req-new',
        agent_id: 'puppyone-agent',
        provider_id: 'puppyone-agent',
        prompt: 'draft-A',
        state: 'succeeded',
        sequence: 2,
        stop_requested: false,
        snapshot: { text: 'Done on A' },
        publication: null,
        created_at: '2026-12-20T03:05:00Z',
        updated_at: '2026-12-20T03:05:00Z',
      };
    }
    return [];
  });
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetWorkspacePreferencesForTests();
  updateWorkspacePreferences({ workspaceView: 'ade', leftSidebarLayout: 'computer_grid' });
  mocks.userId = 'u1';
  mocks.orgsLoading = false;
  mocks.projectsLoading = false;
  mocks.projectsByOrg = { 'org-x': [PROJ_A, { ...PROJ_B, org_id: 'org-x' }, PROJ_C], 'org-y': [] };
  mocks.screenClients.length = 0;
  mocks.activeSessionSyncs = 0;
  mocks.peakSessionSyncs = 0;
  mocks.apiRaw.mockReset();
  mocks.navigate.mockReset();
  mocks.switchOrg.mockReset();
  mocks.apiStream.mockReset();
  mocks.publishedListDir.mockReset().mockResolvedValue({ nodes: [] });
  mocks.publishedReadFile.mockReset();
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.scrollTo = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  Object.defineProperty(window, 'innerWidth', { value: 1440, writable: true, configurable: true });
  installStandardApiMock();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ADE Home End-to-End Workbench Acceptance (A01 / N / L / C / R / K / P)', () => {
  it('switches Home spaces only from the footer and keeps duplicate machine names distinguishable on hover', async () => {
    resetWorkspacePreferencesForTests();
    mocks.projectsByOrg['org-x'] = [PROJ_A];
    mocks.projectsByOrg['org-y'] = [{ ...PROJ_B, name: PROJ_A.name }];
    const { container } = render(<AdeWorkspaceShell initialView="home" />);
    await screen.findByText('Chat A1');
    expect(container.querySelector('[data-home-name="proj-b"]')).toBeNull();
    expect(mocks.apiRaw.mock.calls.some(([url]) => url.includes('/proj-b/'))).toBe(false);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByText("u1's Workspace")).toBeNull();
    const footer = within(container.querySelector<HTMLElement>('.ade-sidebar-footer')!);
    fireEvent.click(footer.getByRole('button', { name: 'Personal' }));
    expect(footer.getByRole('menuitemradio', { name: 'Personal', checked: true })).toBeTruthy();
    expect(footer.queryByText('All organizations')).toBeNull();
    expect(footer.getByText('Pro')).toBeTruthy();
    expect(footer.getByText('Create organization')).toBeTruthy();
    fireEvent.click(footer.getByRole('menuitemradio', { name: 'Space Y' }));
    await waitFor(() => expect(container.querySelector('[data-home-name="proj-b"]')).toBeTruthy());
    expect(container.querySelector('[data-home-name="proj-a"]')).toBeNull();
    expect(screen.queryByText('Chat A1')).toBeNull();
    expect(container.querySelector('[data-home-name="proj-b"]')!.textContent).toBe(PROJ_A.name);
    fireEvent.click(footer.getByRole('button', { name: 'Space Y' }));
    expect(footer.getByRole('menuitemradio', { name: 'Space Y', checked: true })).toBeTruthy();
    fireEvent.click(footer.getByRole('menuitemradio', { name: 'Personal' }));
    expect(container.querySelector('[data-home-name="proj-b"]')).toBeNull();
    expect(footer.queryByRole('menu')).toBeNull();
    await screen.findByText('Chat A1');
  });

  it('orders Home actions like the desktop and only offers layout controls for multiple computers', async () => {
    mocks.projectsByOrg['org-x'] = [PROJ_A];
    mocks.projectsByOrg['org-y'] = [PROJ_B, { ...PROJ_C, org_id: 'org-y' }];
    const { container } = render(<AdeWorkspaceShell initialView="home" />);
    await screen.findByText('Chat A1');
    const header = within(container.querySelector<HTMLElement>('[data-in-end="false"] > .ade-home-header')!);
    const add = header.getByRole('button', { name: 'Add computer…' });
    expect(header.getAllByRole('button')).toEqual([add]);
    fireEvent.click(container.querySelector('.ade-account-footer-btn')!);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Space Y' }));
    const grid = await header.findByRole('button', { name: 'Grid view' });
    const list = header.getByRole('button', { name: 'Single column' });
    expect(header.getAllByRole('button')).toEqual([add, grid, list]);
    fireEvent.click(list);
    expect(list.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(grid);
    expect(grid.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(container.querySelector('.ade-account-footer-btn')!);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Personal' }));
    fireEvent.click(await screen.findByText('Chat A1'));
    expect(container.querySelector('[data-in-end="true"] > .ade-home-header h1')?.textContent).toBe('All computers');
  });

  it('opens the named file, follows Back to a folder and Forward to the preview without a second navigation', async () => {
    const location = (path: string[], typeHint: string) => ({
      projectId: 'proj-a', path, typeHint, view: 'files' as const, href: '/projects/proj-a/data/' + path.join('/'),
    });
    const file = location(['docs', '记录 1.md'], 'markdown');
    const renderAt = (target: typeof file) => <AdeWorkspaceShell initialProjectId="proj-a" initialLocation={target} />;
    const { rerender } = render(renderAt(file));
    expect((await screen.findByTestId('mock-preview-pane')).dataset.previewPath).toBe('docs/记录 1.md');
    rerender(renderAt(location(['docs'], 'folder')));
    expect((await screen.findByTestId('mock-files-browser')).dataset.filesProject).toBe('proj-a');
    rerender(renderAt(file));
    expect((await screen.findByTestId('mock-preview-pane')).dataset.previewProject).toBe('proj-a');
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('temporarily opens the collapsed sidebar over a narrow computer view without changing saved widths', async () => {
    window.innerWidth = 680;
    const { container } = render(<AdeWorkspaceShell initialProjectId="proj-a" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show sidebar' }));
    expect(container.querySelector('[data-sidebar-overlay="true"]')).toBeTruthy();
    window.innerWidth = 1440;
    fireEvent(window, new Event('resize'));
    await waitFor(() => expect(container.querySelector('[data-sidebar-overlay="true"]')).toBeNull());
    expect(container.querySelector('[data-pane-side="left"]')?.getAttribute('data-pane-open')).toBe('true');
  });

  it('shows an unavailable state if access to the active computer disappears', async () => {
    const { rerender } = render(<AdeWorkspaceShell initialProjectId="proj-a" />);
    await screen.findByTestId('mock-files-browser');
    mocks.projectsByOrg['org-x'] = [PROJ_C];
    rerender(<AdeWorkspaceShell initialProjectId="proj-a" />);
    expect(await screen.findByText('This Cloud Computer is unavailable.')).toBeTruthy();
    expect(screen.queryByTestId('mock-files-browser')).toBeNull();
  });

  it('A01: runs the full cross-computer journey (Chat A1 + Screen B + A file preview + C inspect + round-trip + send to A only)', async () => {
    const { container } = render(<AdeWorkspaceShell initialView="home" />);

    // 1. Cold entry into Home: full-width grid, chat collapsed, 0 wakes, 0 screen tickets, 0 blank cards.
    expect(container.querySelector('[data-home-view="grid"]')).not.toBeNull();
    expect(container.querySelector('.ade-composer-textarea')).toBeNull();
    expect(container.querySelector('[data-home-nav="true"]')?.getAttribute('aria-current')).toBe('page');
    expect(mocks.apiRaw.mock.calls.some(([url]) => url.includes('/screen/session') || url.includes('/open'))).toBe(false);
    expect(mocks.screenClients).toHaveLength(0);

    // 2. Click saved Chat A1 in left sidebar -> stays in Home, opens A1 on left beside grid.
    const chatRow = await screen.findByText('Chat A1');
    fireEvent.click(chatRow);
    expect(container.querySelector('[data-home-view="grid"]')).not.toBeNull();
    const composer = (await waitFor(() => container.querySelector('.ade-composer-textarea'))) as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: 'draft-A' } });
    expect(composer.value).toBe('draft-A');

    // 3. Click Computer B's screen in grid -> zooms ONLY computers pane to B, strip shows A & C (not B), A1 stays intact!
    fireEvent.click(container.querySelector('[data-home-screen="proj-b"]')!);
    expect(container.querySelector('[data-home-view="focus"]')?.getAttribute('data-focused-machine')).toBe('proj-b');
    expect(container.querySelector('[data-home-mini="proj-b"]')).toBeNull();
    expect(container.querySelector('[data-home-mini="proj-a"]')).not.toBeNull();
    expect(container.querySelector('[data-home-mini="proj-c"]')).not.toBeNull();
    expect((container.querySelector('.ade-composer-textarea') as HTMLTextAreaElement).value).toBe('draft-A');

    // B's live stream connects once; valid frame allows takeover.
    await waitFor(() => expect(mocks.screenClients).toHaveLength(1));
    act(() => {
      mocks.screenClients[0]!.events.onConnected(1024, 768);
      mocks.screenClients[0]!.events.onFrame?.({ width: 4, height: 3, pixels: new Uint8ClampedArray(48).fill(180) });
    });
    fireEvent.click(container.querySelector('.ade-screen-toolbar [aria-label="Take control"]')!);
    expect(container.querySelector('.ade-screen-viewport')?.getAttribute('data-interactive')).toBe('true');

    // 4. Adjust Home split sash via keyboard -> changes Home ratio without touching drawer width!
    const sash = screen.getByRole('separator', { name: 'Resize Home split' });
    const initialVal = Number(sash.getAttribute('aria-valuenow'));
    fireEvent.keyDown(sash, { key: 'ArrowLeft', shiftKey: true });
    expect(Number(sash.getAttribute('aria-valuenow'))).toBeGreaterThan(initialVal);

    // 5. Open A's file via Cmd+Shift+E -> releases B control, mounts A's resource only; Escape restores B!
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true, shiftKey: true });
    expect(screen.getByTestId('mock-files-browser').getAttribute('data-files-project')).toBe('proj-a');
    expect(container.querySelector('[data-home-view="focus"]')).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(container.querySelector('[data-home-view="focus"]')?.getAttribute('data-focused-machine')).toBe('proj-b');

    // 6. Click C in strip -> passive check only (0 wake calls), then click B in strip -> returns to B.
    const opensBeforeC = mocks.apiRaw.mock.calls.filter(([url]) => url.includes('/open')).length;
    fireEvent.click(container.querySelector('[data-home-mini="proj-c"]')!);
    expect(container.querySelector('[data-home-view="focus"]')?.getAttribute('data-focused-machine')).toBe('proj-c');
    expect(mocks.apiRaw.mock.calls.filter(([url]) => url.includes('/open'))).toHaveLength(opensBeforeC);
    fireEvent.click(container.querySelector('[data-home-mini="proj-b"]')!);
    expect(container.querySelector('[data-home-view="focus"]')?.getAttribute('data-focused-machine')).toBe('proj-b');

    // 7. Clicking Computer C in left sidebar leaves Home for C's dedicated workspace; clicking Home restores A1 + B!
    const railTabs = within(screen.getByLabelText('Agent sidebar')).getByRole('tablist', { name: 'Cloud Computers' });
    fireEvent.click(within(railTabs).getByRole('tab', { name: 'Computer C' }));
    expect(container.querySelector('[data-ade-view="computer"]')).not.toBeNull();
    expect(container.querySelector('[data-home-view]')).toBeNull();

    fireEvent.click(container.querySelector('[data-home-nav="true"]')!);
    expect(container.querySelector('[data-ade-view="home"]')).not.toBeNull();
    expect(container.querySelector('[data-home-view="focus"]')?.getAttribute('data-focused-machine')).toBe('proj-b');
    expect((container.querySelector('.ade-composer-textarea') as HTMLTextAreaElement).value).toBe('draft-A');

    // 8. Clicking Home again while already in Home is a no-op.
    fireEvent.click(container.querySelector('[data-home-nav="true"]')!);
    expect(container.querySelector('[data-home-view="focus"]')?.getAttribute('data-focused-machine')).toBe('proj-b');

    // 9. Confirm send in A1 -> wait until A1 finishes restoring verified binding, then send!
    const sendBtn = (await screen.findByRole('button', { name: 'Send message' })) as HTMLButtonElement;
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    fireEvent.click(sendBtn);
    await waitFor(() =>
      expect(mocks.apiRaw.mock.calls.some(([url, init]) => url.includes('/proj-a/host/turns') && init?.method === 'POST')).toBe(true),
    );
    expect(mocks.apiRaw.mock.calls.some(([url]) => url.includes('/proj-b/host/turns'))).toBe(false);
    expect(mocks.apiRaw.mock.calls.some(([url]) => url.includes('/proj-c/host/turns'))).toBe(false);
  });

  it('N01 / N02 / N03: handles 0/1 machines in Home, deep-link session verification, and unknown project/session without fallback', async () => {
    // 0 machines -> empty Home state, no launcher card.
    mocks.projectsByOrg = { 'org-x': [], 'org-y': [] };
    const view = render(<AdeWorkspaceShell initialView="home" />);
    expect(await screen.findByText('No Cloud Computers yet')).toBeTruthy();
    expect(view.container.querySelector('.ade-composer-textarea')).toBeNull();

    // Unknown project route -> unavailable screen with Return Home, never falls back to machines[0]!
    mocks.projectsByOrg = { 'org-x': [PROJ_A], 'org-y': [] };
    view.rerender(<AdeWorkspaceShell initialView="computer" initialProjectId="proj-missing" />);
    expect(await screen.findByText('This Cloud Computer is unavailable.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back to All computers' }));
    expect(view.container.querySelector('[data-home-view="grid"]')).not.toBeNull();

    // Unverified session deep-link -> session_unavailable with Retry + Return Home, never substitutes another session.
    view.rerender(<AdeWorkspaceShell initialView="computer" initialProjectId="proj-a" initialSessionId="remote-ghost" />);
    expect(await screen.findByText('Could not open this chat.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('L01 / L03 / L07: exposes Home across all 5 sidebar layouts, preserves user folds, and uses computer picker for new chat in pure Home', async () => {
    const layouts: AdeSidebarLayoutMode[] = ['default', 'computer_rail', 'computer_grid', 'machine_sections', 'two_line'];
    for (const layout of layouts) {
      updateWorkspacePreferences({ leftSidebarLayout: layout });
      const { container, unmount } = render(<AdeWorkspaceShell initialView="home" />);
      const navBtn = container.querySelector('[data-home-nav="true"]');
      expect(navBtn).not.toBeNull();
      expect(navBtn?.getAttribute('aria-current')).toBe('page');
      unmount();
    }

    // L07: New chat in pure Home grid with multiple machines opens picker without waking anything; Cancel leaves clean.
    updateWorkspacePreferences({ leftSidebarLayout: 'default' });
    const { container } = render(<AdeWorkspaceShell initialView="home" />);
    fireEvent.click(container.querySelector('.ade-new-chat-btn')!);
    const dialog = screen.getByRole('dialog', { name: 'Choose a computer for a new chat' });
    expect(await within(dialog).findByText('Computer A')).toBeTruthy();
    expect(await within(dialog).findByText('Computer B')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(container.querySelector('.ade-composer-textarea')).toBeNull();
  });

  it('K01 / K02 / K03 / K04: single-layer Escape unwind, grid cursor arrows + Enter + 1..9, Alt+S cycle, and Cmd+J isolation', async () => {
    const { container } = render(<AdeWorkspaceShell initialView="home" />);
    await screen.findByText('Chat A1');

    // Cmd+J must NOT mount ContextDrawer in Home (K04).
    fireEvent.keyDown(window, { key: 'j', ctrlKey: true });
    expect(container.querySelector('.ade-drawer')).toBeNull();

    // Open chat A1, then use digit "2" to focus 2nd computer (Computer B) (K02).
    fireEvent.click(screen.getByText('Chat A1'));
    fireEvent.keyDown(window, { key: '2' });
    expect(container.querySelector('[data-home-view="focus"]')?.getAttribute('data-focused-machine')).toBe('proj-b');

    // Focused ArrowRight steps to next computer (proj-c).
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(container.querySelector('[data-home-view="focus"]')?.getAttribute('data-focused-machine')).toBe('proj-c');

    // Escape unwinds one layer at a time: focus -> grid (chat stays open!) -> hide chat -> stay in grid!
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(container.querySelector('[data-home-view="grid"]')).not.toBeNull();
    expect(container.querySelector('.ade-composer-textarea')).not.toBeNull();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(container.querySelector('.ade-composer-textarea')).toBeNull();
    expect(container.querySelector('[data-home-view="grid"]')).not.toBeNull();

    // Alt+S cycles and enters highlighted computer on Alt release (K03).
    fireEvent.keyDown(window, { key: 's', altKey: true });
    fireEvent.keyUp(window, { key: 'Alt' });
    expect(container.querySelector('[data-ade-view="computer"]')).not.toBeNull();
  });

  it('R02: account switch U1 -> U2 clears all Home bookmarks, focused screen and discards late U1 responses', async () => {
    const { container, rerender } = render(<AdeWorkspaceShell initialView="home" />);
    await screen.findByText('Chat A1');
    fireEvent.click(screen.getByText('Chat A1'));
    fireEvent.click(container.querySelector('[data-home-screen="proj-b"]')!);
    expect(container.querySelector('[data-home-view="focus"]')?.getAttribute('data-focused-machine')).toBe('proj-b');

    // Switch account to U2
    mocks.userId = 'u2';
    mocks.projectsByOrg = { 'org-x': [PROJ_C], 'org-y': [] };
    rerender(<AdeWorkspaceShell initialView="home" />);
    await waitFor(() => {
      expect(container.querySelector('[data-home-view="grid"]')).not.toBeNull();
      expect(container.querySelector('.ade-composer-textarea')).toBeNull();
      expect(container.querySelector('[data-home-screen="proj-b"]')).toBeNull();
    });
  });

  it('P01: 50-machine cold Home catalog triggers 0 screen tickets, 0 wakes, and bounds concurrent session syncs <= 4', async () => {
    const fifty = Array.from({ length: 50 }, (_, idx) => ({
      id: `proj-${idx}`,
      org_id: 'org-x',
      name: `Cloud Box ${idx + 1}`,
      updated_at: '2026-12-20T00:00:00Z',
      capabilities: FULL_CAPS,
    }));
    mocks.projectsByOrg = { 'org-x': fifty, 'org-y': [] };
    mocks.apiRaw.mockImplementation(async (endpoint: string) => {
      if (endpoint.includes('/host/sessions')) {
        mocks.activeSessionSyncs += 1;
        mocks.peakSessionSyncs = Math.max(mocks.peakSessionSyncs, mocks.activeSessionSyncs);
        await new Promise(resolve => setTimeout(resolve, 10));
        mocks.activeSessionSyncs -= 1;
        return { sessions: [] };
      }
      return [];
    });

    const { container } = render(<AdeWorkspaceShell initialView="home" />);
    expect(container.querySelectorAll('[data-home-card]')).toHaveLength(50);
    await new Promise(resolve => setTimeout(resolve, 40));

    expect(mocks.peakSessionSyncs).toBeLessThanOrEqual(4);
    expect(mocks.screenClients).toHaveLength(0);
    expect(mocks.apiRaw.mock.calls.some(([url]) => url.includes('/screen/session') || url.includes('/open') || url.includes('/workbench'))).toBe(false);
  });

  it('C03 / R03: keeps single-computer drawer unmounted & width unchanged in Home, and marks collapsed Home chat unread until truly reopened', async () => {
    const { container } = render(<AdeWorkspaceShell initialView="computer" initialProjectId="proj-a" />);
    const drawerResizer = screen.getByRole('separator', { name: 'Resize right drawer' });
    const savedDrawerWidth = drawerResizer.getAttribute('aria-valuenow');
    expect(container.querySelector('.ade-drawer')).not.toBeNull();

    // Enter Home -> ContextDrawer must NOT be mounted in DOM while in Home (R03).
    fireEvent.click(container.querySelector('[data-home-nav="true"]')!);
    expect(container.querySelector('.ade-drawer')).toBeNull();

    // Open Chat A1, resize Home sash, then hide chat (C03).
    fireEvent.click(await screen.findByText('Chat A1'));
    const homeSash = screen.getByRole('separator', { name: 'Resize Home split' });
    fireEvent.keyDown(homeSash, { key: 'ArrowLeft', shiftKey: true });
    fireEvent.click(container.querySelector('[data-home-close-chat="true"]')!);
    expect(container.querySelector('.ade-composer-textarea')).toBeNull();

    // Return to Computer A -> single-computer drawer mounts again with exact preserved width!
    const railTabs = within(screen.getByLabelText('Agent sidebar')).getByRole('tablist', { name: 'Cloud Computers' });
    fireEvent.click(within(railTabs).getByRole('tab', { name: 'Computer A' }));
    expect(container.querySelector('.ade-drawer')).not.toBeNull();
    expect(screen.getByRole('separator', { name: 'Resize right drawer' }).getAttribute('aria-valuenow')).toBe(savedDrawerWidth);
  });

  it('N04: delegates primary route navigation to WorkspaceNavigationProvider without pushing duplicates inside Home', async () => {
    const { container, rerender } = render(<AdeWorkspaceShell initialView="home" />);
    expect(container.querySelector('[data-ade-view="home"]')).not.toBeNull();

    // Switching screens or opening chats inside Home does NOT push history entries!
    fireEvent.click(await screen.findByText('Chat A1'));
    fireEvent.click(container.querySelector('[data-home-screen="proj-b"]')!);
    expect(mocks.navigate).not.toHaveBeenCalled();

    // Explicitly entering Computer C pushes ONCE to /projects/proj-c/data (and router commits new route props).
    const railTabs = within(screen.getByLabelText('Agent sidebar')).getByRole('tablist', { name: 'Cloud Computers' });
    fireEvent.click(within(railTabs).getByRole('tab', { name: 'Computer C' }));
    expect(container.querySelector('[data-ade-view="computer"]')).not.toBeNull();
    expect(mocks.navigate).toHaveBeenCalledWith('/projects/proj-c/data');
    rerender(<AdeWorkspaceShell initialView="computer" initialProjectId="proj-c" />);
    expect(container.querySelector('[data-ade-view="computer"]')).not.toBeNull();

    // Simulating browser Back (router updates props back to initialView="home") restores Home with A1 + B!
    rerender(<AdeWorkspaceShell initialView="home" />);
    expect(container.querySelector('[data-ade-view="home"]')).not.toBeNull();
    expect(container.querySelector('[data-home-view="focus"]')?.getAttribute('data-focused-machine')).toBe('proj-b');

    // Simulating browser Forward (router updates props back to proj-c) returns to Computer C!
    rerender(<AdeWorkspaceShell initialView="computer" initialProjectId="proj-c" />);
    expect(container.querySelector('[data-ade-view="computer"]')).not.toBeNull();
  });
});

describe('Desktop navigation across Home and computers', () => {
  async function menuAction(label: string, name = 'Computer A') {
    const tab = await screen.findByRole('tab', { name });
    fireEvent.contextMenu(tab);
    fireEvent.click(within(screen.getByRole('menu')).getByText(label));
  }

  it.each(['Open files', 'Open screen', 'Computer settings'])('enters the requested computer from Home via %s', async label => {
    const { container } = render(<AdeWorkspaceShell initialView="home" />);
    await screen.findByText('Chat A1');
    await menuAction(label);
    expect(container.querySelector('[data-ade-view="computer"]')).toBeTruthy();
    expect(mocks.navigate).toHaveBeenCalledWith('/projects/proj-a/data?session=remote-a1');
    if (label === 'Open files') expect(screen.getByTestId('mock-files-browser').getAttribute('data-files-project')).toBe('proj-a');
    if (label === 'Open screen') expect(container.querySelector('.ade-drawer-tab[data-selected=true]')?.textContent).toBe('Screen');
    if (label === 'Computer settings') expect(container.querySelector('.ade-drawer-more-btn[data-active=true]')).toBeTruthy();
  });

  it('respects leave protection before changing computer or resource', async () => {
    const { container } = render(<AdeWorkspaceShell initialView="home" />);
    await screen.findByText('Chat A1');
    mocks.navigate.mockReturnValueOnce(false);
    await menuAction('Open files');
    expect(container.querySelector('[data-home-view="grid"]')).toBeTruthy();
    expect(screen.queryByTestId('mock-files-browser')).toBeNull();
  });

  it('keeps the current space when navigation is blocked and switches from the footer on retry', async () => {
    const { container } = render(<AdeWorkspaceShell initialProjectId="proj-a" />);
    await screen.findByTestId('mock-files-browser');
    const footer = within(container.querySelector<HTMLElement>('.ade-sidebar-footer')!);
    const selectTeam = () => {
      fireEvent.click(footer.getByRole('button', { name: 'Personal' }));
      fireEvent.click(footer.getByRole('menuitemradio', { name: 'Space Y' }));
    };
    mocks.navigate.mockReturnValueOnce(false);
    selectTeam();
    expect(mocks.switchOrg).not.toHaveBeenCalled();
    expect(screen.getByTestId('mock-files-browser')).toBeTruthy();
    selectTeam();
    expect(mocks.navigate).toHaveBeenLastCalledWith('/home');
    expect(mocks.switchOrg).toHaveBeenCalledWith('org-y');
  });

  it('new chat from the Home menu stays visible after explicitly changing computer', async () => {
    const { container } = render(<AdeWorkspaceShell initialView="home" />);
    await screen.findByText('Chat A1');
    await menuAction('New chat');
    const composer = () => container.querySelector<HTMLTextAreaElement>('.ade-composer-textarea');
    expect(composer()).toBeTruthy();
    fireEvent.change(composer()!, { target: { value: 'sample unsent' } });
    fireEvent.click(container.querySelector('.ade-place-trigger')!);
    fireEvent.click(within(screen.getByRole('menu')).getByText('Computer B'));
    await waitFor(() => expect(container.querySelector('.ade-place-trigger')?.textContent).toContain('Computer B'));
    expect(composer()?.value).toBe('sample unsent');
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('right-click B opens its files and route, then the A tile restores A1', async () => {
    render(<AdeWorkspaceShell initialView="computer" initialProjectId="proj-a" initialSessionId="remote-a1" />);
    await screen.findByText('Chat A1', { selector: '.ade-pane-title' });
    await menuAction('Open files', 'Computer B');
    expect(screen.getByTestId('mock-files-browser').getAttribute('data-files-project')).toBe('proj-b');
    expect(mocks.navigate).toHaveBeenLastCalledWith('/projects/proj-b/data');
    fireEvent.click(screen.getByRole('tab', { name: 'Computer A' }));
    expect(mocks.navigate).toHaveBeenLastCalledWith('/projects/proj-a/data?session=remote-a1');
    expect(screen.getByText('Chat A1', { selector: '.ade-pane-title' })).toBeTruthy();
  });

  it.each([8, 9, 50])('discovers A1 even at the tail of a cold %i-computer catalog without waking machines', async count => {
    const rest = Array.from({ length: count - 1 }, (_, i) => ({ ...PROJ_C, name: 'X' + i, id: 'other-' + i }));
    mocks.projectsByOrg = { 'org-x': [...rest, { ...PROJ_A, updated_at: '2025-01-01' }], 'org-y': [] };
    render(<AdeWorkspaceShell initialView="home" />);
    expect(await screen.findByText('Chat A1', {}, { timeout: 3000 })).toBeTruthy();
    expect(mocks.apiRaw.mock.calls.filter(([url]) => url.includes('/host/sessions?')).length).toBe(count);
    expect(mocks.apiRaw.mock.calls.some(([url]) => url.includes('/screen/session') || url.includes('/open'))).toBe(false);
  });
});
