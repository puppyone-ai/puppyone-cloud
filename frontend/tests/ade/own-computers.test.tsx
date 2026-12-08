import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseOwnComputers, type OwnComputer } from '@/features/ade/hosts/hostsApi';
import { OwnComputersSection, desktopOpenUrl, lastSeenText } from '@/features/ade/hosts/OwnComputersSection';
import { resetWorkspacePreferencesForTests, setAdeLanguage } from '@/lib/workspacePreferences';

const api = vi.hoisted(() => ({ raw: vi.fn() }));
vi.mock('@/lib/apiClient', () => ({ apiRawRequest: api.raw }));

const CATALOG = {
  devices: [
    {
      id: 'd1',
      name: 'Studio Mac',
      platform: 'darwin',
      state: 'active',
      online: true,
      last_seen_at: '2026-12-09T08:00:00Z',
      folders: [
        { id: 'f1', name: 'puppyone', capabilities: ['folder.read', 'folder.write', 'folder.agent'], state: 'active' },
        { id: 'f2', name: 'old', capabilities: ['folder.read'], state: 'removed' },
        { id: 'f3', name: 'notes', capabilities: ['folder.read'], state: 'active' },
      ],
    },
    { id: 'd2', name: 'Office PC', platform: 'win32', state: 'active', online: false, last_seen_at: '2026-12-08T08:00:00Z', folders: [] },
    { id: 'd3', name: 'Gone', platform: 'darwin', state: 'revoked', online: false, folders: [] },
  ],
  gateway_url: null,
};

describe('your computers (GET /api/v1/hosts)', () => {
  beforeEach(() => {
    api.raw.mockReset();
    resetWorkspacePreferencesForTests();
  });
  afterEach(() => resetWorkspacePreferencesForTests());

  it('reads each computer, its live folders and whether they can be edited', () => {
    const computers = parseOwnComputers(CATALOG);
    expect(computers.map(c => c.name)).toEqual(['Studio Mac', 'Office PC']);
    expect(computers[0].folders).toEqual([
      { id: 'f1', name: 'puppyone', writable: true },
      { id: 'f3', name: 'notes', writable: false },
    ]);
    expect(parseOwnComputers(null)).toEqual([]);
  });

  it('says when a computer was last online, in the window language', () => {
    const now = Date.parse('2026-12-09T08:00:00Z');
    expect(lastSeenText('2026-12-08T08:00:00Z', 'en', now)).toBe('yesterday');
    expect(lastSeenText('2026-12-09T05:00:00Z', 'zh', now)).toBe('3小时前');
    expect(lastSeenText(null, 'en', now)).toBeNull();
  });

  it('opens the desktop app on the channel that matches this site', () => {
    expect(desktopOpenUrl('app.puppyone.ai')).toBe('puppyone://open');
    expect(desktopOpenUrl('qubits.puppyone.ai')).toBe('puppyone-internal://open');
    expect(desktopOpenUrl('localhost')).toBe('puppyone-development://open');
  });

  it('lists them in the sidebar and shows a computer’s folders (Chinese)', async () => {
    setAdeLanguage('zh');
    api.raw.mockResolvedValue(CATALOG);
    render(<OwnComputersSection />);
    expect(await screen.findByText('Studio Mac')).toBeTruthy();
    expect(api.raw).toHaveBeenCalledWith('/api/v1/hosts');
    expect(screen.getByText('你的电脑')).toBeTruthy();
    expect(screen.getByText('在线')).toBeTruthy();
    expect(screen.getByText(/^最后在线 /)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Studio Mac/ }));
    expect(screen.getByText('puppyone')).toBeTruthy();
    expect(screen.getByText('可编辑')).toBeTruthy();
    expect(screen.getByText('仅查看')).toBeTruthy();
    expect(screen.getByRole('link', { name: '在桌面版里打开' }).getAttribute('href')).toBe('puppyone-development://open');
  });

  it('filters by the sidebar search and stays away when the Cloud has no computers', async () => {
    api.raw.mockResolvedValue(CATALOG);
    const { unmount } = render(<OwnComputersSection query="office" />);
    expect(await screen.findByText('Office PC')).toBeTruthy();
    expect(screen.queryByText('Studio Mac')).toBeNull();
    unmount();

    const off = vi.fn(async (): Promise<OwnComputer[]> => {
      throw { status: 404 };
    });
    const { container } = render(<OwnComputersSection read={off} />);
    await waitFor(() => expect(off).toHaveBeenCalled());
    expect(container.textContent).toBe('');
  });
});
