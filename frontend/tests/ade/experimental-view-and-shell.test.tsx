import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ExperimentalViewSettings } from '@/components/settings/ExperimentalViewSettings';
import {
  getWorkspacePreferences,
  resetWorkspacePreferencesForTests,
  setWorkspaceViewMode,
} from '@/lib/workspacePreferences';
import { WorkspaceShellCoordinator } from '@/features/workspace/WorkspaceShellCoordinator';

const nav = vi.hoisted(() => ({
  segments: ['home'] as string[],
  search: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useSelectedLayoutSegments: () => nav.segments,
  useSearchParams: () => nav.search,
}));

vi.mock('@/features/ade/AdeWorkspaceShell', () => ({
  AdeWorkspaceShell: ({
    initialProjectId,
    initialSessionId,
  }: {
    initialProjectId?: string | null;
    initialSessionId?: string | null;
  }) => (
    <div
      data-testid="ade-workspace-shell"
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

  it('defaults workspaceView to IDE View like the desktop and toggles cleanly between IDE and ADE', () => {
    expect(getWorkspacePreferences().workspaceView).toBe('ide');
    render(<ExperimentalViewSettings />);

    const adeCard = screen.getByTestId('workspace-view-ade');
    const ideCard = screen.getByTestId('workspace-view-ide');
    expect(ideCard.getAttribute('aria-pressed')).toBe('true');
    expect(adeCard.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(adeCard);
    expect(getWorkspacePreferences().workspaceView).toBe('ade');
    expect(adeCard.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(ideCard);
    expect(getWorkspacePreferences().workspaceView).toBe('ide');
    expect(ideCard.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Badge' }));
    expect(getWorkspacePreferences().leftSidebarCardMark).toBe('badge');

    fireEvent.click(adeCard);
    expect(getWorkspacePreferences().workspaceView).toBe('ade');
  });

  it('keeps the IDE View until the ADE View is chosen, then mounts it on /home and /projects/*', () => {
    nav.segments = ['projects', 'proj-42', 'data'];
    nav.search = new URLSearchParams('session=sess-9');
    const ideFirst = render(
      <WorkspaceShellCoordinator ideShell={<div data-testid="ide-shell">Classic IDE</div>} />,
    );
    expect(screen.getByTestId('ide-shell')).toBeTruthy();
    expect(screen.queryByTestId('ade-workspace-shell')).toBeNull();
    ideFirst.unmount();

    setWorkspaceViewMode('ade');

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
  });

  it('keeps management routes like /settings/experimental in the standard chrome even in ADE mode', () => {
    setWorkspaceViewMode('ade');
    nav.segments = ['settings', 'experimental'];
    render(
      <WorkspaceShellCoordinator ideShell={<div data-testid="ide-shell">Settings Route</div>} />,
    );
    expect(screen.getByTestId('ide-shell')).toBeTruthy();
    expect(screen.queryByTestId('ade-workspace-shell')).toBeNull();
  });
});
