import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdeWorkspaceShell } from '@/features/ade/AdeWorkspaceShell';
import {
  resetWorkspacePreferencesForTests,
  getWorkspacePreferences,
  updateWorkspacePreferences,
  type AdeSidebarLayoutMode,
} from '@/lib/workspacePreferences';
import { hydrateLibraryState } from '@/features/ade/store/libraryPersistence';
import { compactTime } from '@/features/ade/sidebar/sidebarHelpers';
import { translateAde } from '@/features/ade/i18n';

const mocks = vi.hoisted(() => ({
  apiRaw: vi.fn(),
  projects: [
    {
      id: 'proj-alpha',
      org_id: 'org-1',
      name: 'Alpha Machine',
      description: '',
      visibility: 'private',
      updated_at: '2026-12-05T10:00:00Z',
      permissions: ['project.read', 'project.write', 'project.settings.manage', 'project.delete'],
    },
    {
      id: 'proj-beta',
      org_id: 'org-1',
      name: 'Beta Machine',
      description: '',
      visibility: 'private',
      updated_at: '2026-12-04T10:00:00Z',
      permissions: ['project.read', 'project.write', 'project.settings.manage', 'project.delete'],
    },
  ],
}));

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'dark', setTheme: vi.fn() }) }));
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
  useProjects: () => ({ projects: mocks.projects, isLoading: false, error: null, refresh: vi.fn() }),
  refreshProjects: vi.fn(),
  refreshAllContentNodes: vi.fn(),
  refreshProjectHistory: vi.fn(),
}));
vi.mock('@/lib/apiClient', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/apiClient')>();
  return { ...actual, apiRawRequest: mocks.apiRaw, apiStreamRequest: vi.fn() };
});
vi.mock('@/components/UserMenuPanel', () => ({ default: () => null }));

function renderShell(layout: AdeSidebarLayoutMode) {
  resetWorkspacePreferencesForTests();
  updateWorkspacePreferences({ workspaceView: 'ade', leftSidebarLayout: layout });
  render(<AdeWorkspaceShell initialProjectId="proj-alpha" />);
  return screen.getByLabelText('Agent sidebar');
}

it('uses desktop grid widths for a fresh profile and keeps saved tree layouts and custom widths', () => {
  resetWorkspacePreferencesForTests();
  expect(getWorkspacePreferences().leftSidebarLayout).toBe('computer_grid');
  expect(hydrateLibraryState('fresh-layout')).toMatchObject({ sidebarWidth: 290, drawer: { width: 360 } });
  resetWorkspacePreferencesForTests();
  localStorage.setItem('puppyone_workspace_preferences_v1', JSON.stringify({ leftSidebarLayout: 'default', adeAllSpaces: true }));
  expect(getWorkspacePreferences()).toMatchObject({ leftSidebarLayout: 'default' });
  expect(getWorkspacePreferences()).not.toHaveProperty('adeAllSpaces');
  localStorage.setItem('custom-layout', JSON.stringify({ sidebarWidth: 330, drawerWidth: 560 }));
  expect(hydrateLibraryState('custom-layout')).toMatchObject({ sidebarWidth: 330, drawer: { width: 560 } });
  localStorage.removeItem('custom-layout');
  resetWorkspacePreferencesForTests();
});

describe('ADE sidebar layouts follow the desktop', () => {
  beforeEach(() => {
    window.localStorage.clear();
    mocks.apiRaw.mockReset();
    mocks.apiRaw.mockImplementation(async (endpoint: string) => {
      if (endpoint.includes('/api/v1/agent-config/')) return { code: 0, data: [] };
      if (endpoint.includes('/host/sessions')) return [];
      throw Object.assign(new Error('Not Found'), { status: 404 });
    });
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps a top bar with the hide control above New chat in Default', () => {
    const sidebar = renderShell('default');
    const top = sidebar.querySelector('.ade-sidebar-top') as HTMLElement;
    expect(within(top).getByRole('button', { name: 'Hide sidebar' })).toBeTruthy();
    expect(within(top).getByRole('button', { name: 'Search chats' })).toBeTruthy();
    // New chat is its own row under the bar, never inside it.
    expect(within(top).queryByText('New chat')).toBeNull();
    expect(sidebar.querySelector('.ade-new-chat-wrap .ade-new-chat-btn')).toBeTruthy();
  });

  it('turns only the chevron glyph, which lives in the computer logo slot', () => {
    const sidebar = renderShell('default');
    const heading = sidebar.querySelector('[data-ade-machine-header="proj-alpha"]') as HTMLElement;
    const button = heading.querySelector('.ade-machine-mark-slot .ade-machine-chevron-btn') as HTMLElement;
    expect(button).toBeTruthy();
    // The button carries no rotation state; its glyph does.
    expect(button.getAttribute('data-folded')).toBeNull();
    expect(button.getAttribute('data-open')).toBeNull();
    const glyph = button.querySelector('.ade-machine-chevron-glyph');
    expect(glyph?.getAttribute('data-open')).toMatch(/true|false/);
    // No chevron trails the name while the logo is shown.
    expect(heading.querySelector('.ade-machine-chevron-inline')).toBeNull();
  });

  it('grid: icon-only tiles, the chosen computer named once in its header, no New chat row', () => {
    const sidebar = renderShell('computer_grid');
    expect(sidebar.querySelector('.ade-new-chat-btn')).toBeNull();
    const tiles = within(sidebar).getByRole('tablist', { name: 'Cloud Computers' });
    const alpha = within(tiles).getByRole('tab', { name: 'Alpha Machine' });
    expect(alpha.getAttribute('aria-selected')).toBe('true');
    expect(alpha.textContent).toBe('');
    expect(within(tiles).getByRole('tab', { name: 'Beta Machine' }).getAttribute('aria-selected')).toBe('false');
    const header = sidebar.querySelector('.ade-chosen-header') as HTMLElement;
    expect(within(header).getByText('Alpha Machine')).toBeTruthy();
    expect(within(header).getByRole('button', { name: 'New chat' })).toBeTruthy();
    // The grid relies on ⌘K / the top bar; its header carries no search.
    expect(within(header).queryByRole('button', { name: 'Search' })).toBeNull();
    // No collapsible computer heading inside the grid's list.
    expect(sidebar.querySelector('.ade-machine-header')).toBeNull();
  });

  it('rail: the logo column beside the chosen computer, search in its header', () => {
    const sidebar = renderShell('computer_rail');
    expect(sidebar.querySelector('.ade-new-chat-btn')).toBeNull();
    const top = sidebar.querySelector('.ade-sidebar-top') as HTMLElement;
    expect(within(top).queryByRole('button', { name: 'Search chats' })).toBeNull();
    const rail = sidebar.querySelector('.ade-computer-rail') as HTMLElement;
    expect(within(rail).getAllByRole('tab')).toHaveLength(2);
    const header = sidebar.querySelector('.ade-rail-column .ade-chosen-header') as HTMLElement;
    expect(within(header).getByRole('button', { name: 'Search' })).toBeTruthy();
    expect(within(header).getByRole('button', { name: 'New chat' })).toBeTruthy();
  });

  it('sections: calm section headings with a hairline between computers', () => {
    const sidebar = renderShell('machine_sections');
    expect(sidebar.querySelector('.ade-new-chat-btn')).toBeTruthy();
    const headings = sidebar.querySelectorAll('.ade-machine-header[data-variant="section"]');
    expect(headings).toHaveLength(2);
    expect(sidebar.querySelectorAll('.ade-section-divider')).toHaveLength(1);
    expect(sidebar.querySelector('.ade-guide-machine')).toBeNull();
  });

  it('sections without computer logos put the chevron after the name', () => {
    resetWorkspacePreferencesForTests();
    updateWorkspacePreferences({
      workspaceView: 'ade',
      leftSidebarLayout: 'two_line',
      leftSidebarHideComputerLogo: true,
    });
    render(<AdeWorkspaceShell initialProjectId="proj-alpha" />);
    const sidebar = screen.getByLabelText('Agent sidebar');
    const heading = sidebar.querySelector('.ade-machine-header[data-variant="section"]') as HTMLElement;
    expect(heading.querySelector('.ade-machine-mark-slot')).toBeNull();
    expect(heading.querySelector('.ade-machine-chevron-inline .ade-machine-chevron-glyph')).toBeTruthy();
  });
});

describe('web chrome: one 48px band, no title-bar stand-ins', () => {
  beforeEach(() => {
    window.localStorage.clear();
    mocks.apiRaw.mockReset();
    mocks.apiRaw.mockImplementation(async (endpoint: string) => {
      if (endpoint.includes('/api/v1/agent-config/')) return { code: 0, data: [] };
      if (endpoint.includes('/host/sessions')) return [];
      throw Object.assign(new Error('Not Found'), { status: 404 });
    });
    Element.prototype.scrollIntoView = vi.fn();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('the sidebar band leads with the mark; the bench band has no show-sidebar control', () => {
    const sidebar = renderShell('computer_grid');
    const top = sidebar.querySelector('.ade-sidebar-top') as HTMLElement;
    expect(top.firstElementChild?.classList.contains('ade-sidebar-brand')).toBe(true);
    expect(within(top).getByText('PuppyOne')).toBeTruthy();
    const buttons = within(top).getAllByRole('button').map(b => b.getAttribute('aria-label'));
    expect(buttons).toEqual(['Search chats', 'Hide sidebar']);
    const bench = document.querySelector('.ade-bench-main') as HTMLElement;
    expect(within(bench).queryByRole('button', { name: 'Show sidebar' })).toBeNull();
  });

  it('hiding the sidebar leaves a rail of the same computers, whose mark shows it again', async () => {
    // No route project here: a route's project re-asserts itself over any switch.
    resetWorkspacePreferencesForTests();
    updateWorkspacePreferences({ workspaceView: 'ade', leftSidebarLayout: 'computer_grid' });
    render(<AdeWorkspaceShell initialView="computer" />);
    const sidebar = screen.getByLabelText('Agent sidebar');
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Hide sidebar' }));

    const rail = screen.getByRole('complementary', { name: 'Collapsed sidebar' });
    expect(within(rail).getByRole('button', { name: 'New chat' })).toBeTruthy();
    const tiles = within(rail).getByRole('tablist', { name: 'Cloud Computers' });
    expect(within(tiles).getAllByRole('tab')).toHaveLength(2);
    expect(within(tiles).getByRole('tab', { name: 'Alpha Machine' }).getAttribute('aria-selected')).toBe('true');

    // Switching computers needs no sidebar.
    fireEvent.click(within(tiles).getByRole('tab', { name: 'Beta Machine' }));
    expect(within(tiles).getByRole('tab', { name: 'Beta Machine' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.click(within(rail).getByRole('button', { name: 'Show sidebar' }));
    await waitFor(() => {
      expect(screen.queryByRole('complementary', { name: 'Collapsed sidebar' })).toBeNull();
    });
    expect(screen.getByLabelText('Agent sidebar').getAttribute('aria-hidden')).toBeNull();
  });

  it('the drawer band leads with the computer chip, as on the desktop; closed, the mark moves to the bench band', () => {
    renderShell('computer_grid');
    const header = document.querySelector('.ade-drawer-header') as HTMLElement;
    const chip = header.firstElementChild as HTMLElement;
    expect(chip.getAttribute('aria-label')).toBe('Hide right sidebar');
    expect(within(chip).getByText('Alpha Machine')).toBeTruthy();
    const tabs = within(header).getByRole('navigation');
    expect(header.lastElementChild).toBe(tabs);
    expect(chip.nextElementSibling?.contains(within(header).getByRole('button', { name: 'Computer actions' }))).toBe(true);
    expect(chip.textContent).toBe('Alpha Machine');
    expect(chip.title).toContain('Asleep');
    expect(within(tabs).getAllByRole('button').map(tab => tab.textContent)).toEqual(['Files']); // This project has no agent.run grant.

    fireEvent.click(chip);
    const bench = document.querySelector('.ade-bench-main .ade-pane-header') as HTMLElement;
    expect(bench.lastElementChild?.getAttribute('aria-label')).toBe('Show right sidebar');
  });
});

describe('two-line row time', () => {
  const t = (key: Parameters<typeof translateAde>[1], params?: Record<string, string | number>) =>
    translateAde('en', key, params);
  const now = Date.parse('2026-12-09T12:00:00Z');

  it('reads like the desktop: now, minutes, hours, yesterday, days, then a date', () => {
    expect(compactTime(now - 20_000, 'en', t, now)).toBe('Now');
    expect(compactTime(now - 5 * 60_000, 'en', t, now)).toBe('5m ago');
    expect(compactTime(now - 3 * 3_600_000, 'en', t, now)).toBe('3h ago');
    expect(compactTime(now - 26 * 3_600_000, 'en', t, now)).toBe('Yesterday');
    expect(compactTime(now - 3 * 86_400_000, 'en', t, now)).toBe('3d ago');
    expect(compactTime(Date.parse('2026-11-02T12:00:00Z'), 'en', t, now)).toBe('Nov 2');
    expect(compactTime(now - 3 * 3_600_000, 'zh', (k, p) => translateAde('zh', k, p), now)).toBe('3小时前');
  });
});
