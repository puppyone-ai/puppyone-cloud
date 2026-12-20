import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdeWorkspaceShell } from '@/features/ade/AdeWorkspaceShell';
import {
  getWorkspacePreferences,
  resetWorkspacePreferencesForTests,
  setWorkspaceViewMode,
  setLeftSidebarLayout,
} from '@/lib/workspacePreferences';

const mocks = vi.hoisted(() => ({
  apiRaw: vi.fn(),
  apiStream: vi.fn(),
  deleteProject: vi.fn(),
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
      capabilities: ['project.read', 'content.write', 'agent.run', 'project.settings.manage', 'project.delete'],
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
vi.mock('@/lib/projectsApi', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/projectsApi')>()),
  deleteProject: mocks.deleteProject,
}));
vi.mock('@/lib/contentTreeApi', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/contentTreeApi')>();
  return {
    ...actual,
    listDir: (...args: unknown[]) => mocks.publishedListDir(...args),
    readFile: (...args: unknown[]) => mocks.publishedReadFile(...args),
  };
});
// jsdom has no canvas; the banner is decorative, not part of the interaction under test.
vi.mock('@/features/ade/livery/LiveryBanner', () => ({ LiveryBanner: () => null }));
vi.mock('@/components/UserMenuPanel', () => ({
  default: () => null,
}));

describe('Web ADE Shell End-to-End Interactions', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetWorkspacePreferencesForTests();
    mocks.apiRaw.mockReset();
    mocks.apiStream.mockReset();
    mocks.deleteProject.mockReset();
    mocks.publishedListDir.mockReset();
    mocks.publishedReadFile.mockReset();
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['editor', 'terminal', 'input', 'composer', 'dialog', 'menu', 'remote screen', 'handled', 'repeat', 'IME', 'Safari IME', 'workspace'])(
    'respects keyboard ownership: %s', async surface => {
      mocks.apiRaw.mockResolvedValue([]);
      mocks.publishedListDir.mockResolvedValue({ nodes: [] });
      setWorkspaceViewMode('ade');
      const { container } = render(<AdeWorkspaceShell initialProjectId="proj-alpha" />);
      const composer = container.querySelector('textarea')!;
      expect(composer).toBeTruthy();
      const target = surface === 'composer' ? composer : document.createElement(surface === 'input' ? 'input' : 'div');
      if (target !== composer) container.append(target);
      if (surface === 'editor') target.setAttribute('contenteditable', 'true');
      if (surface === 'terminal') target.className = 'xterm';
      if (surface === 'remote screen') target.setAttribute('role', 'application');
      if (surface === 'menu' || surface === 'dialog') target.setAttribute('role', surface);
      if (surface === 'handled') target.addEventListener('keydown', event => event.preventDefault());
      const press = (key: string, modifiers: KeyboardEventInit) => fireEvent.keyDown(target, {
        key, ...modifiers, repeat: surface === 'repeat', isComposing: surface === 'IME', keyCode: surface === 'Safari IME' ? 229 : 0,
      });
      press('ArrowRight', { altKey: true, shiftKey: true });
      expect(container.querySelectorAll('.ade-composer-textarea')).toHaveLength(surface === 'workspace' ? 2 : 1);
      press('a', { ctrlKey: true, shiftKey: true });
      expect(getWorkspacePreferences().workspaceView).toBe(surface === 'workspace' ? 'ide' : 'ade');
    },
  );

  async function requestMachineDeletion() {
    setLeftSidebarLayout('default');
    mocks.apiRaw.mockResolvedValue([]);
    mocks.publishedListDir.mockResolvedValue({ nodes: [] });
    render(<AdeWorkspaceShell initialProjectId="proj-alpha" />);
    const header = document.querySelector('[data-ade-machine-header="proj-alpha"]')!;
    fireEvent.contextMenu(header);
    fireEvent.click(await screen.findByRole('menuitem', { name: /Delete computer/ }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('Alpha Machine');
    expect(dialog.textContent).toContain('permanently removed');
    expect(mocks.deleteProject).not.toHaveBeenCalled();
    return dialog;
  }

  it.each(['cancel', 'backdrop', 'Escape'])('does not delete the cloud computer on %s', async action => {
    const dialog = await requestMachineDeletion();
    if (action === 'Escape') fireEvent.keyDown(window, { key: 'Escape' });
    else fireEvent.click(action === 'cancel' ? within(dialog).getByText('Cancel') : dialog.parentElement!);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.deleteProject).not.toHaveBeenCalled();
  });

  it('deletes exactly the confirmed machine once and locks dismissal until the request settles', async () => {
    let finish!: () => void;
    mocks.deleteProject.mockReturnValueOnce(new Promise<void>(done => { finish = done; }));
    const dialog = await requestMachineDeletion();
    const confirm = within(dialog).getByRole('button', { name: 'Delete computer' }) as HTMLButtonElement;
    fireEvent.click(confirm);
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    fireEvent.click(within(dialog).getByText('Cancel'));
    fireEvent.click(dialog.parentElement!);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(mocks.deleteProject.mock.calls).toEqual([['proj-alpha']]);
    finish();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps the computer and confirmation available after deletion fails', async () => {
    mocks.deleteProject.mockRejectedValueOnce(new Error('Delete unavailable'));
    const dialog = await requestMachineDeletion();
    fireEvent.click(within(dialog).getByText('Delete computer'));
    expect(await screen.findByText('Delete unavailable')).toBeTruthy();
    expect(document.querySelector('[data-ade-machine-header="proj-alpha"]')).not.toBeNull();
    fireEvent.click(within(dialog).getByText('Cancel'));
    expect(mocks.deleteProject).toHaveBeenCalledTimes(1);
  });

  it('defaults the workspace view to ADE like the desktop and switches cleanly to IDE and back', () => {
    resetWorkspacePreferencesForTests();
    expect(getWorkspacePreferences().workspaceView).toBe('ade');
    setWorkspaceViewMode('ide');
    expect(getWorkspacePreferences().workspaceView).toBe('ide');
    setWorkspaceViewMode('ade');
    expect(getWorkspacePreferences().workspaceView).toBe('ade');
  });

  it('rechecks denied screen access without activating the machine or buying credits', async () => {
    let entitled = false;
    mocks.publishedListDir.mockResolvedValue({ nodes: [], total: 0 });
    mocks.apiRaw.mockImplementation(async (path: string) => {
      if (path.endsWith('/workbench')) {
        return { workspace: {
          id: 'wb-1', generation: 'gen1', project_id: 'proj-alpha', state: 'running',
          sandbox: {
            desktop_entitled: entitled,
            features: [{ id: 'screen_stream', enabled: false, installed: false, reason: 'not_installed' }],
          },
        } };
      }
      return [];
    });
    render(<AdeWorkspaceShell initialProjectId="proj-alpha" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Screen' }));
    expect(await screen.findByText('Upgrade to unlock Cloud Screen')).toBeTruthy();
    entitled = true;
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Activate Cloud Screen')).toBeTruthy();
    expect(mocks.apiRaw.mock.calls.some(([url]) => /workbench\/(sandbox|screen\/session)$/.test(url))).toBe(false);
  });

  it.each([
    [{ code: 'desktop_plan_required' }, 'Upgrade to unlock Cloud Screen'],
    [{ code: 402, data: { code: 'desktop_plan_required' } }, 'Upgrade to unlock Cloud Screen'],
    [{ code: 503, data: { code: 'desktop_entitlement_unavailable' } }, 'Could not verify Cloud Screen access. Please try again.'],
  ])('handles the HTTP error detail for %s without retrying a rejected screen ticket', async (detail, message) => {
    mocks.publishedListDir.mockResolvedValue({ nodes: [], total: 0 });
    mocks.apiRaw.mockImplementation(async (path: string) => {
      if (path.endsWith('/workbench')) {
        return { workspace: {
          id: 'wb-1', generation: 'gen1', project_id: 'proj-alpha', state: 'running',
          sandbox: { features: [{ id: 'screen_stream', enabled: true, installed: true }] },
        } };
      }
      if (path.endsWith('/agent-compute')) {
        return { personal_agent: { id: 'personal', state: 'running', project_id: 'proj-alpha' } };
      }
      if (path.endsWith('/screen/session')) {
        throw Object.assign(new Error('Ticket refused'), { detail });
      }
      return [];
    });
    render(<AdeWorkspaceShell initialProjectId="proj-alpha" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Screen' }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(mocks.apiRaw.mock.calls.filter(([url]) => url.endsWith('/screen/session'))).toHaveLength(1);
  });

  it('loads files cleanly via published fallback on live 500 without retrying agent-config in a loop', async () => {
    setLeftSidebarLayout('default');
    mocks.apiRaw.mockImplementation(async (endpoint: string) => {
      if (endpoint.includes('/api/v1/agent-config/')) {
        return { code: 0, data: [{ id: 'agent-default', is_default: true }] };
      }
      if (endpoint.includes('/host/sessions')) {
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
    const header = document.querySelector<HTMLElement>('.ade-drawer-header')!;
    const resources = within(header).getByRole('navigation', { name: 'Computer surfaces' });
    expect(header.lastElementChild).toBe(resources);
    expect(header.firstElementChild?.nextElementSibling?.querySelector('button')?.getAttribute('aria-label'))
      .toBe('Computer actions');
    expect(within(resources).getAllByRole('button').map(tab => tab.textContent)).toEqual(['Screen', 'Files']);
    expect(within(resources).getByRole('button', { name: 'Files', pressed: true })).toBeTruthy();

    // Files fall back transparently from live 500 to Git published content tree & render Rust tactile SVG tiles
    await waitFor(() => {
      expect(screen.getByText('README.md')).toBeTruthy();
      expect(screen.getByText('docs')).toBeTruthy();
    });
    const drawer = screen.getByLabelText('Computer inspector');
    expect(drawer.querySelector('.ade-files-browser[data-desk], .ade-files-browser[data-power]')).toBeNull();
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
    expect(within(sidebar).getByText('Empty')).toBeTruthy();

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
    expect(within(drawer).queryByText('Icons')).toBeNull();
    fireEvent.click(within(drawer).getByRole('button', { name: 'Computer actions' }));
    fireEvent.click(within(drawer).getByRole('button', { name: 'Files' }));
    fireEvent.click(within(drawer).getByRole('button', { name: 'Computer actions' }));
    const hidden = within(drawer).getByRole('menuitemcheckbox', { name: 'Show hidden files' });
    fireEvent.click(hidden);
    expect(getWorkspacePreferences().adeShowHiddenFiles).toBe(true);
    expect(within(drawer).getByText('Icons')).toBeTruthy();
    expect(within(drawer).getByText('List')).toBeTruthy();
    expect(within(drawer).getByText('Outline')).toBeTruthy();
    expect(within(drawer).getByText('History')).toBeTruthy();
    expect(within(drawer).getByText('Access')).toBeTruthy();
    expect(within(drawer).getByText('Cloud Computer settings')).toBeTruthy();
    expect(within(drawer).getByText('Hide right sidebar')).toBeTruthy();
  });
});
