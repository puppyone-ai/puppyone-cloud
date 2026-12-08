import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdeWorkspaceShell } from '@/features/ade/AdeWorkspaceShell';
import {
  getWorkspacePreferences,
  resetWorkspacePreferencesForTests,
  setWorkspaceViewMode,
} from '@/lib/workspacePreferences';

const mocks = vi.hoisted(() => ({
  apiRaw: vi.fn(),
  apiStream: vi.fn(),
  publishedListDir: vi.fn(),
  publishedReadFile: vi.fn(),
  projects: [
    {
      id: 'proj-alpha',
      org_id: 'org-1',
      name: 'Alpha Machine',
      description: 'Test cloud computer',
      visibility: 'private',
      updated_at: '2026-12-05T10:00:00Z',
      permissions: ['project.read', 'project.write', 'project.settings.manage', 'project.delete'],
    },
  ],
}));

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }) }));
vi.mock('@/contexts/SupabaseAuthProvider', () => ({
  useAuth: () => ({
    session: { access_token: 'tok-1', user: { id: 'user-1', email: 'dev@puppyone.ai', user_metadata: { name: 'Dev' } } },
    userId: 'user-1',
    isAuthReady: true,
  }),
}));
vi.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => ({
    orgs: [{ id: 'org-1', name: 'Personal', type: 'personal', member_count: 1 }],
    currentOrg: { id: 'org-1', name: 'Personal', type: 'personal', member_count: 1 },
    switchOrg: vi.fn(),
    refreshOrgs: vi.fn(),
    isLoading: false,
    error: null,
  }),
}));
vi.mock('@/lib/hooks/useData', () => ({
  useProjects: () => ({
    projects: mocks.projects,
    isLoading: false,
    error: null,
    refresh: vi.fn(),
  }),
  refreshProjects: vi.fn(),
  refreshAllContentNodes: vi.fn(),
  refreshProjectHistory: vi.fn(),
}));
vi.mock('@/lib/apiClient', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/apiClient')>();
  return {
    ...actual,
    apiRawRequest: mocks.apiRaw,
    apiStreamRequest: mocks.apiStream,
  };
});
vi.mock('@/lib/contentTreeApi', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/contentTreeApi')>();
  return {
    ...actual,
    listDir: (...args: unknown[]) => mocks.publishedListDir(...args),
    readFile: (...args: unknown[]) => mocks.publishedReadFile(...args),
  };
});
vi.mock('@/components/UserMenuPanel', () => ({
  default: () => null,
}));

describe('Web ADE Shell End-to-End Interactions', () => {
  beforeEach(() => {
    window.localStorage.clear();
    mocks.apiRaw.mockReset();
    mocks.apiStream.mockReset();
    mocks.publishedListDir.mockReset();
    mocks.publishedReadFile.mockReset();
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defaults the workspace view to IDE like the desktop and switches cleanly to ADE and back', () => {
    resetWorkspacePreferencesForTests();
    expect(getWorkspacePreferences().workspaceView).toBe('ide');
    setWorkspaceViewMode('ade');
    expect(getWorkspacePreferences().workspaceView).toBe('ade');
    setWorkspaceViewMode('ide');
    expect(getWorkspacePreferences().workspaceView).toBe('ide');
  });

  it('loads files cleanly via published fallback on live 500 without retrying agent-config in a loop', async () => {
    mocks.apiRaw.mockImplementation(async (endpoint: string) => {
      if (endpoint.includes('/api/v1/agent-config/')) {
        return { code: 0, data: [{ id: 'agent-default', is_default: true }] };
      }
      if (endpoint.includes('/api/v1/agents/sessions')) {
        return [];
      }
      if (endpoint.endsWith('/workbench/files?generation=gen-err&path=')) {
        throw Object.assign(new Error('workbench_provider_authentication'), { status: 500 });
      }
      if (endpoint.endsWith('/workbench')) {
        return {
          workspace: {
            id: 'wb-1',
            generation: 'gen-err',
            project_id: 'proj-alpha',
            state: 'running',
            target_ref: 'workspace',
            sandbox: {
              profile: 'base',
              features: [{ id: 'screen_stream', enabled: false, installed: false, reason: 'not_installed' }],
            },
          },
        };
      }
      if (endpoint.endsWith('/workbench/presence')) {
        throw Object.assign(new Error('Not Found'), { status: 404 });
      }
      if (endpoint.endsWith('/workbench/sandbox')) {
        return {
          profile: 'desktop',
          features: [{ id: 'screen_stream', enabled: true, installed: true, reason: null }],
        };
      }
      return {};
    });

    mocks.publishedListDir.mockResolvedValue({
      nodes: [
        { id: 'n1', name: 'README.md', path: 'README.md', type: 'markdown', size_bytes: 42 },
        { id: 'n2', name: 'docs', path: 'docs', type: 'folder', children_count: 2 },
      ],
      total: 2,
    });

    render(<AdeWorkspaceShell initialProjectId="proj-alpha" />);

    // Blank launcher + Files + Screen header tabs appear immediately
    expect(screen.getByText('What do you want to do today?')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Files' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Screen' })).toBeTruthy();

    // Files fall back transparently from live 500 to Git published content tree & render Rust tactile SVG tiles
    await waitFor(() => {
      expect(screen.getByText('README.md')).toBeTruthy();
      expect(screen.getByText('docs')).toBeTruthy();
    });
    const drawer = screen.getByLabelText('Computer inspector');
    const layeredTiles = Array.from(
      drawer.querySelectorAll<HTMLElement>('.ade-file-tile-wrap[data-layered="true"]'),
    );
    expect(layeredTiles.map(tile => tile.dataset.tileKind)).toEqual(
      expect.arrayContaining(['folder', 'markdown']),
    );
    expect(drawer.querySelector('.ade-tile-part-flap')).toBeTruthy();
    expect(drawer.querySelector('.ade-tile-part-curl')).toBeTruthy();

    // Clicking "New chat" on the machine NEVER adds a blank "New chat" card row to the Left Sidebar
    const sidebar = screen.getByLabelText('Agent sidebar');
    fireEvent.click(within(sidebar).getByRole('button', { name: 'New chat here' }));
    expect(sidebar.querySelectorAll('.ade-card-row')).toHaveLength(0);
    expect(within(sidebar).getByText('No chats yet')).toBeTruthy();

    // Agent config was fetched exactly ONCE (zero retry loop!)
    const agentConfigCalls = mocks.apiRaw.mock.calls.filter(c =>
      String(c[0]).includes('/api/v1/agent-config/'),
    );
    expect(agentConfigCalls).toHaveLength(1);

    // Switch to Cloud Screen tab -> shows Rust Activate Cloud Screen card
    fireEvent.click(screen.getByRole('button', { name: 'Screen' }));
    await waitFor(() => {
      expect(screen.getByText('Activate Cloud Screen')).toBeTruthy();
    });

    // Clicking Activate Screen calls PUT /workbench/sandbox with desktop + screen_stream
    fireEvent.click(screen.getByRole('button', { name: 'Activate Screen' }));
    await waitFor(() => {
      const sandboxPut = mocks.apiRaw.mock.calls.find(
        c => String(c[0]).endsWith('/workbench/sandbox') && (c[1] as RequestInit)?.method === 'PUT',
      );
      expect(sandboxPut).toBeTruthy();
      expect(JSON.parse(String((sandboxPut?.[1] as RequestInit)?.body))).toEqual({
        desktop: true,
        screen_stream: true,
        apply_now: true,
      });
    });

    // Overflow ··· menu in ContextDrawer exposes Rust exact labels & view modes
    fireEvent.click(within(drawer).getByRole('button', { name: 'Computer actions' }));
    expect(within(drawer).getByText('Icons')).toBeTruthy();
    expect(within(drawer).getByText('List')).toBeTruthy();
    expect(within(drawer).getByText('Outline')).toBeTruthy();
    expect(within(drawer).getByText('History')).toBeTruthy();
    expect(within(drawer).getByText('Access')).toBeTruthy();
    expect(within(drawer).getByText('Cloud Computer settings')).toBeTruthy();
    expect(within(drawer).getByText('Hide right sidebar')).toBeTruthy();
  });
});
