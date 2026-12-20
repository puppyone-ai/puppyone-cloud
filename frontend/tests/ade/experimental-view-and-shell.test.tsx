import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { AdeAppearanceSettings } from '@/components/settings/AdeAppearanceSettings';
import { ExperimentalViewSettings } from '@/components/settings/ExperimentalViewSettings';
import {
  getWorkspacePreferences,
  setAdeLanguage,
  WorkspaceViewGuard,
  resetWorkspacePreferencesForTests,
  setWorkspaceViewMode,
} from '@/lib/workspacePreferences';
import { WorkspaceShellCoordinator } from '@/features/workspace/WorkspaceShellCoordinator';

const nav = vi.hoisted(() => ({
  segments: ['home'] as string[],
  search: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/' + nav.segments.join('/'),
  useSearchParams: () => nav.search,
}));

vi.mock('@/features/ade/AdeWorkspaceShell', () => ({
  AdeWorkspaceShell: ({
    initialLocation,
    initialProjectId,
    initialSessionId,
  }: {
    initialLocation?: { path: string[] };
    initialProjectId?: string | null;
    initialSessionId?: string | null;
  }) => (
    <div
      data-testid="ade-workspace-shell"
      data-path={initialLocation?.path.join('/')}
      data-project={initialProjectId ?? ''}
      data-session={initialSessionId ?? ''}
    >
      ADE Shell
    </div>
  ),
}));

describe('Experimental View Settings & Dual-Core Shell Coordinator', () => {
  beforeEach(() => {
    resetWorkspacePreferencesForTests();
    nav.segments = ['home'];
    nav.search = new URLSearchParams();
  });

  it('uses Chinese labels and respects editor leave guards when changing modes', () => {
    setAdeLanguage('zh');
    const guard = vi.fn(() => false);
    render(<WorkspaceViewGuard.Provider value={guard}>
      <ExperimentalViewSettings /><AdeAppearanceSettings />
    </WorkspaceViewGuard.Provider>);
    expect(screen.getByRole('button', { name: '电脑网格' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('group', { name: '文字大小' })).toBeTruthy();
    fireEvent.click(screen.getByTestId('workspace-view-ide'));
    expect(guard).toHaveBeenCalledOnce();
    expect(getWorkspacePreferences().workspaceView).toBe('ade');
  });

  it('defaults workspaceView to ADE View like the desktop and toggles cleanly between ADE and IDE', () => {
    expect(getWorkspacePreferences().workspaceView).toBe('ade');
    render(<ExperimentalViewSettings />);

    const adeCard = screen.getByTestId('workspace-view-ade');
    const ideCard = screen.getByTestId('workspace-view-ide');
    expect(adeCard.getAttribute('aria-pressed')).toBe('true');
    expect(ideCard.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(ideCard);
    expect(getWorkspacePreferences().workspaceView).toBe('ide');
    expect(ideCard.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(adeCard);
    expect(getWorkspacePreferences().workspaceView).toBe('ade');
    expect(adeCard.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Badge' }));
    expect(getWorkspacePreferences().leftSidebarCardMark).toBe('badge');

    fireEvent.click(ideCard);
    expect(getWorkspacePreferences().workspaceView).toBe('ide');
  });

  it('mounts ADE View by default on /home and /projects/* and switches cleanly to IDE View and back', () => {
    nav.segments = ['projects', 'proj-42', 'data'];
    nav.search = new URLSearchParams('session=sess-9');
    const { rerender } = render(
      <WorkspaceShellCoordinator ideShell={<div data-testid="ide-shell">Classic IDE</div>} />,
    );

    const ade = screen.getByTestId('ade-workspace-shell');
    expect(ade.dataset.project).toBe('proj-42');
    expect(ade.dataset.session).toBe('sess-9');
    expect(screen.queryByTestId('ide-shell')).toBeNull();

    setWorkspaceViewMode('ide');
    rerender(
      <WorkspaceShellCoordinator ideShell={<div data-testid="ide-shell">Classic IDE</div>} />,
    );
    expect(screen.getByTestId('ide-shell')).toBeTruthy();
    expect(screen.queryByTestId('ade-workspace-shell')).toBeNull();

    setWorkspaceViewMode('ade');
    rerender(
      <WorkspaceShellCoordinator ideShell={<div data-testid="ide-shell">Classic IDE</div>} />,
    );
    expect(screen.getByTestId('ade-workspace-shell')).toBeTruthy();
    expect(screen.queryByTestId('ide-shell')).toBeNull();
  });

  it('decodes file paths once and leaves project management and standalone preview links in their native shell', () => {
    nav.segments = ['projects', 'a', 'data', 'docs/%E6%96%87%20%23.md'];
    const view = <WorkspaceShellCoordinator ideShell={<div>Project tools</div>} />;
    const { rerender } = render(view);
    expect(screen.getByTestId('ade-workspace-shell').dataset.path).toBe('docs/文 #.md');
    for (const segments of [['projects', 'a', 'settings'], ['space-id', 'preview', 'doc']]) {
      nav.segments = segments;
      rerender(React.cloneElement(view));
      expect(screen.getByText('Project tools')).toBeTruthy();
    }
  });

  it('keeps management routes like /settings/experimental in the standard chrome even in ADE mode', () => {
    nav.segments = ['settings', 'experimental'];
    render(
      <WorkspaceShellCoordinator ideShell={<div data-testid="ide-shell">Settings Route</div>} />,
    );
    expect(screen.getByTestId('ide-shell')).toBeTruthy();
    expect(screen.queryByTestId('ade-workspace-shell')).toBeNull();
  });
});
