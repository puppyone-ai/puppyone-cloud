import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AdeComposer } from '@/features/ade/bench/AdeComposer';
import { AdeArtifactCard, AdeFileChipCard } from '@/features/ade/bench/AdeArtifactCard';
import { ComputerMark } from '@/features/ade/computer/ComputerMark';
import { COMPUTER_SHAPES } from '@/features/ade/computer/computerShapes';
import { CardMark } from '@/features/ade/sidebar/CardMark';
import { StatusMark } from '@/features/ade/sidebar/StatusMark';
import { leafNode, splitPane } from '@/features/ade/store/paneTree';
import type { AdeCard } from '@/features/ade/types';

function makeTestCard(paneCount: 1 | 2 = 1): AdeCard {
  const s1 = {
    id: 'sess-1',
    projectId: 'proj-1',
    remoteSessionId: 'remote-1',
    agentId: 'agent-1',
    title: 'First chat',
    visibility: 'private' as const,
    ownerUserId: 'user-1',
    ownerName: 'Alice',
    createdAt: 1,
    updatedAt: 2,
  };
  const s2 = {
    id: 'sess-2',
    projectId: 'proj-1',
    remoteSessionId: 'remote-2',
    agentId: 'agent-1',
    title: 'Second chat',
    visibility: 'private' as const,
    ownerUserId: 'user-1',
    ownerName: 'Alice',
    createdAt: 1,
    updatedAt: 2,
  };
  const baseTree = leafNode(s1.id);
  const layout = paneCount === 2 ? splitPane(baseTree, s1.id, s2.id, 'horizontal') : baseTree;
  return {
    id: 'card-1',
    projectId: 'proj-1',
    spaceId: null,
    title: null,
    sessions: paneCount === 2 ? [s1, s2] : [s1],
    layout,
    focusedSessionId: s1.id,
    unread: false,
    updatedAt: 2,
  };
}

describe('ADE UI Components Parity', () => {
  it('renders all 12 Hall-of-Fame retro ComputerMark SVGs with evenodd paths and busy indicator', () => {
    for (const shape of COMPUTER_SHAPES) {
      const { container, unmount } = render(
        <ComputerMark shape={shape} color={0x3b82f6} size={24} dark={false} busy />,
      );
      const svg = container.querySelector('svg');
      expect(svg).toBeTruthy();
      expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24');
      expect(container.querySelectorAll('path').length).toBeGreaterThan(0);
      expect(container.querySelector('.ade-computer-busy-blink')).toBeTruthy();
      unmount();
    }
  });

  it('renders StatusMark variants (quiet running spinner, waiting, failed, unread)', () => {
    const { container: runC } = render(<StatusMark kind="running" size={16} dark={false} />);
    expect(runC.querySelector('svg.ade-status-ring[aria-label="Running"]')).toBeTruthy();

    const { container: waitC } = render(<StatusMark kind="waiting" size={16} dark />);
    expect(waitC.querySelector('svg[aria-label="Waiting for approval"]')).toBeTruthy();

    const { container: failC } = render(<StatusMark kind="failed" size={16} dark={false} />);
    expect(failC.querySelector('svg[aria-label="Failed"]')).toBeTruthy();

    const { container: unreadC } = render(<StatusMark kind="unread" size={16} dark={false} />);
    expect(unreadC.querySelector('svg[aria-label="Unread"]')).toBeTruthy();
  });

  it('renders CardMark with built-in-agent SVG for single cards and equal flex cells for multi-pane cards', () => {
    const singleCard = makeTestCard(1);
    const { container: singleLight } = render(
      <CardMark card={singleCard} styleMode="minimap" dark={false} selected={false} />,
    );
    expect(singleLight.querySelector<HTMLElement>('.ade-agent-mask')?.style.maskImage)
      .toContain('/icons/agents/built-in-agent.svg');

    const { container: singleDark } = render(
      <CardMark card={singleCard} styleMode="minimap" dark selected={false} />,
    );
    expect(singleDark.querySelector<HTMLElement>('.ade-agent-mask')?.style.maskImage)
      .toContain('/icons/agents/built-in-agent.svg');

    const multiCard = makeTestCard(2);
    const { container: mini } = render(
      <CardMark card={multiCard} styleMode="minimap" dark={false} selected />,
    );
    expect(mini.querySelector('.ade-card-minimap-frame')).toBeTruthy();

    const { container: badge } = render(
      <CardMark card={multiCard} styleMode="badge" dark={false} selected={false} />,
    );
    expect(badge.querySelector('.ade-card-badge-cutout')).toBeTruthy();
  });

  it('AdeComposer supports Enter submit, Shift+Enter newline, team visibility toggle, and @file drop mentions', () => {
    const onDraftChange = vi.fn();
    const onVisibilityChange = vi.fn();
    const onSubmit = vi.fn();
    const onStop = vi.fn();

    render(
      <AdeComposer
        draft="Inspect"
        attachments={[]}
        isEmptyTeamDraft
        visibility="project"
        isRunning={false}
        isStopping={false}
        isBusy={false}
        tucked
        onDraftChange={onDraftChange}
        onVisibilityChange={onVisibilityChange}
        onAddAttachments={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onSubmit={onSubmit}
        onStop={onStop}
      />,
    );

    const textarea = screen.getByRole('textbox');
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole('button', { name: /Only me/i }));
    expect(onVisibilityChange).toHaveBeenCalledWith('private');

    // Drag & drop a workspace file path into the composer -> inserts @path mention
    const frame = textarea.closest('.ade-composer-frame')!;
    fireEvent.drop(frame, {
      dataTransfer: {
        getData: (mime: string) =>
          mime === 'application/x-puppyone-ade-file' ? 'docs/architecture.md' : '',
        files: [],
      },
    });
    expect(onDraftChange).toHaveBeenCalledWith('Inspect @docs/architecture.md ');
  });

  it('AdeComposer renders stop button while running and disables submit when empty', () => {
    const onStop = vi.fn();
    const { rerender } = render(
      <AdeComposer
        draft=""
        attachments={[]}
        isEmptyTeamDraft={false}
        visibility="private"
        isRunning
        isStopping={false}
        isBusy={false}
        onDraftChange={vi.fn()}
        onVisibilityChange={vi.fn()}
        onAddAttachments={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onSubmit={vi.fn()}
        onStop={onStop}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onStop).toHaveBeenCalledOnce();

    rerender(
      <AdeComposer
        draft="   "
        attachments={[]}
        isEmptyTeamDraft={false}
        visibility="private"
        isRunning={false}
        isStopping={false}
        isBusy={false}
        onDraftChange={vi.fn()}
        onVisibilityChange={vi.fn()}
        onAddAttachments={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onSubmit={vi.fn()}
        onStop={onStop}
      />,
    );
    expect((screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('AdeArtifactCard toggles View source / Preview, extracts HTML title, and renders Claude-style File Artifact Card', () => {
    const onOpenInteractive = vi.fn();
    const onOpenFile = vi.fn();
    const { container } = render(
      <>
        <AdeArtifactCard
          language="html"
          code="<title>Revenue Chart</title><div>$120k</div>"
          onOpenInteractive={onOpenInteractive}
        />
        <AdeFileChipCard path="reports/q4.md" onOpen={onOpenFile} />
      </>,
    );

    expect(screen.getByText('Revenue Chart')).toBeTruthy();
    const iframe = container.querySelector('iframe');
    expect(iframe).toBeTruthy();
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts');

    fireEvent.click(screen.getByRole('button', { name: 'View source' }));
    expect(container.querySelector('iframe')).toBeNull();
    expect(screen.getByText(/\$120k/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Preview$/ }));
    expect(onOpenInteractive).not.toHaveBeenCalled();

    const previewButtons = screen.getAllByRole('button', { name: /Preview/i });
    fireEvent.click(previewButtons[previewButtons.length - 1]!);
    expect(onOpenInteractive).toHaveBeenCalledWith(
      expect.stringContaining('<div>$120k</div>'),
      'Revenue Chart',
    );

    fireEvent.click(screen.getByRole('button', { name: /q4\.md/i }));
    expect(onOpenFile).toHaveBeenCalledWith('reports/q4.md');
  });
});
