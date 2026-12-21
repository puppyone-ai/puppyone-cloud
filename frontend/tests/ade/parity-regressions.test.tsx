import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { AdeArtifactCard } from '@/features/ade/bench/AdeArtifactCard';
import { cloudDeterministicIdentity } from '@/features/ade/computer/cloudAppearance';
import { AdeMermaidCard } from '@/features/ade/bench/AdeMermaidCard';
import {
  extractPlanItems,
  extractReasoningFromRun,
  ToolDiffBlock,
} from '@/features/ade/bench/AdeTranscriptExtras';
import {
  looksLikeWorkspaceFilePath,
  stripLineAnchor,
} from '@/features/ade/bench/AdeTranscriptParts';
import {
  pickFreshCloudModel,
} from '@/features/ade/computer/computerShapes';
import { AdeFileTileIcon } from '@/features/ade/drawer/AdeFileTileIcon';
import { uniqueSiblingName } from '@/features/ade/drawer/drawerFilesOps';
import {
  AdeFilesSkeleton,
  AdeLoadingArea,
  AdeLoadingMark,
  AdeSidebarSkeleton,
  AdeSpinner,
} from '@/features/ade/loading/AdeLoadingMark';
import {
  buildOrderedDitherMask,
  ORDERED_DITHER_LIGHT,
  paintOrderedDitherFrame,
} from '@/features/ade/loading/orderedDitherField';
import {
  resetWorkspacePreferencesForTests,
  setAdeLoadingStyle,
} from '@/lib/workspacePreferences';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';
import {
  attachTreeAtEdge,
  computeSubtreeMinSize,
  countLeaves,
  leafNode,
} from '@/features/ade/store/paneTree';
import type { AgentRun, AgentSession, AgentTool } from '@/features/agent/runtime/types';

function makeRemoteSession(
  id: string,
  ownerUserId: string,
  title: string,
  updatedAt = '2026-12-07T10:00:00Z',
): AgentSession {
  return {
    id,
    agent_id: 'agent-1',
    title,
    mode: 'auto',
    visibility: 'project',
    owner_user_id: ownerUserId,
    owner_name: ownerUserId === 'user-me' ? 'Me' : 'Teammate',
    created_at: updatedAt,
    updated_at: updatedAt,
  };
}

describe('Web ADE Parity Regressions', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('sandboxes SVG artifacts inside <iframe sandbox=""> with script-src none and zero inline DOM injection', () => {
    const maliciousSvg = '<svg xmlns="http://www.w3.org/2000/svg"><script>window.__xss=1</script><circle r="10"/></svg>';
    const { container } = render(
      <AdeArtifactCard language="svg" code={maliciousSvg} dark={false} />,
    );
    const iframe = container.querySelector<HTMLIFrameElement>('iframe.ade-artifact-svg-iframe');
    expect(iframe).toBeTruthy();
    expect(iframe?.getAttribute('sandbox')).toBe('');
    expect(iframe?.getAttribute('srcDoc') ?? iframe?.srcdoc).toContain("script-src 'none'");
    expect(container.querySelector('.ade-artifact-preview-wrap svg')).toBeNull();
  });

  it('classifies workspace file paths accurately and strips line anchors without JS false positives', () => {
    expect(looksLikeWorkspaceFilePath('src/app.ts:42')).toBe(true);
    expect(looksLikeWorkspaceFilePath('src/app.ts:42:10')).toBe(true);
    expect(looksLikeWorkspaceFilePath('Dockerfile')).toBe(true);
    expect(looksLikeWorkspaceFilePath('notes/plan.md')).toBe(true);
    expect(looksLikeWorkspaceFilePath('console.log')).toBe(false);
    expect(looksLikeWorkspaceFilePath('Math.max')).toBe(false);
    expect(looksLikeWorkspaceFilePath('v1.2.3')).toBe(false);
    expect(looksLikeWorkspaceFilePath('https://example.com/a.md')).toBe(false);
    expect(stripLineAnchor('/workspace/repo/src/app.ts:42:5')).toBe('src/app.ts');
  });

  it('renders AdeMermaidCard flowchart SVG and toggles cleanly to source view', () => {
    const code = 'flowchart LR\n  A[Start] --> B[Build]\n  B --> C[Ship]';
    const { container } = render(<AdeMermaidCard code={code} />);
    expect(container.querySelector('svg.ade-mermaid-svg')).toBeTruthy();
    expect(container.textContent).toContain('Start');
    expect(container.textContent).toContain('Ship');

    fireEvent.click(screen.getByRole('button', { name: 'View source' }));
    expect(container.querySelector('svg.ade-mermaid-svg')).toBeNull();
    expect(container.querySelector('pre')?.textContent).toContain('flowchart LR');
  });

  it('extracts <think> reasoning, structured plan checklists, and renders unified tool diffs', () => {
    const run: AgentRun = {
      id: 'run-1',
      project_id: 'proj-1',
      agent_id: 'agent-1',
      session_id: 'sess-1',
      request_id: 'req-1',
      prompt: 'Inspect',
      state: 'succeeded',
      sequence: 1,
      stop_requested: false,
      created_at: '2026-12-07T10:00:00Z',
      updated_at: '2026-12-07T10:00:05Z',
      tools: [],
      snapshot: { text: '<think>Checking files carefully</think>\nDone!' },
      publication: null,
    };
    const extracted = extractReasoningFromRun(run);
    expect(extracted.reasoning).toBe('Checking files carefully');
    expect(extracted.cleanText).toBe('Done!');

    const planTool: AgentTool = {
      call_id: 'c1',
      name: 'update_plan',
      state: 'completed',
      input: {
        todos: [
          { content: 'Audit parity', status: 'completed' },
          { content: 'Verify build', status: 'in_progress' },
        ],
      },
    };
    const items = extractPlanItems(planTool);
    expect(items).toEqual([
      { label: 'Audit parity', status: 'completed' },
      { label: 'Verify build', status: 'in_progress' },
    ]);

    const { container } = render(
      <ToolDiffBlock filePath="src/main.ts" diffText={'@@ -1 +1 @@\n-old\n+new\n+extra'} />,
    );
    expect(container.querySelector('.ade-diff-stat-add')?.textContent).toBe('+2');
    expect(container.querySelector('.ade-diff-stat-del')?.textContent).toBe('−1');
  });

  it('P0-9: never prunes the current user sessions on partial sync, while pruning absent teammate sessions', () => {
    const store = new AdeLibraryStore('p0-9-test');
    store.mergeRemoteSessions(
      'proj-1',
      [
        makeRemoteSession('own-1', 'user-me', 'My older chat'),
        makeRemoteSession('mate-1', 'user-other', 'Teammate private chat'),
      ],
      'user-me',
    );
    expect(store.getSnapshot().cards.length).toBe(2);

    // Partial/paginated sync returns only a newer session — own-1 MUST remain, mate-1 is pruned.
    store.mergeRemoteSessions(
      'proj-1',
      [makeRemoteSession('own-2', 'user-me', 'My newest chat')],
      'user-me',
    );
    const remoteIds = store
      .getSnapshot()
      .cards.flatMap(c => c.sessions.map(s => s.remoteSessionId));
    expect(remoteIds).toContain('own-1');
    expect(remoteIds).toContain('own-2');
    expect(remoteIds).not.toContain('mate-1');
  });

  it('enforces same-project guards, preserves subtree splits, and computes recursive sash min sizes', () => {
    const store = new AdeLibraryStore('pane-ops-test');
    store.mergeRemoteSessions(
      'proj-a',
      [
        makeRemoteSession('s-a1', 'user-me', 'Chat A1'),
        makeRemoteSession('s-a2', 'user-me', 'Chat A2'),
      ],
      'user-me',
    );
    store.mergeRemoteSessions(
      'proj-b',
      [makeRemoteSession('s-b1', 'user-me', 'Chat B1')],
      'user-me',
    );
    const snap = store.getSnapshot();
    const c1 = snap.cards.find(c => c.sessions[0]?.remoteSessionId === 's-a1')!;
    const c2 = snap.cards.find(c => c.sessions[0]?.remoteSessionId === 's-a2')!;
    const cOther = snap.cards.find(c => c.sessions[0]?.remoteSessionId === 's-b1')!;
    const spaceB = store.createSessionGroup('proj-b', 'Space B');

    // Cross-project move must be rejected.
    store.moveCardToSpace(c1.id, spaceB.id);
    expect(store.getSnapshot().cards.find(c => c.id === c1.id)?.spaceId).toBeNull();

    // Combining pane from c2 into c1 merges them and removes empty c2.
    store.combinePaneIntoCard(c2.id, c2.focusedSessionId, c1.id);
    const merged = store.getSnapshot().cards.find(c => c.id === c1.id)!;
    expect(merged.sessions.length).toBe(2);
    expect(store.getSnapshot().cards.find(c => c.id === c2.id)).toBeUndefined();

    // Cross-project combinePaneIntoCard is refused.
    store.combinePaneIntoCard(cOther.id, cOther.focusedSessionId, c1.id);
    expect(store.getSnapshot().cards.find(c => c.id === c1.id)?.sessions.length).toBe(2);

    // attachTreeAtEdge refuses exceeding MAX_CARD_PANES (6) instead of truncating.
    const fourLeaves = attachTreeAtEdge(
      attachTreeAtEdge(leafNode('a'), 'a', leafNode('b'), 'right')!,
      'b',
      attachTreeAtEdge(leafNode('c'), 'c', leafNode('d'), 'bottom')!,
      'right',
    )!;
    expect(countLeaves(fourLeaves)).toBe(4);
    expect(attachTreeAtEdge(fourLeaves, 'a', fourLeaves, 'right')).toBeNull();
    expect(computeSubtreeMinSize(fourLeaves)).toEqual({ width: 850, height: 525 });
  });

  it('generates collision-safe sibling names, unclaimed cloud models, and detached desk shadows on FileTileIcon', () => {
    expect(uniqueSiblingName('Untitled.md', ['README.md'])).toBe('Untitled.md');
    expect(uniqueSiblingName('Untitled.md', ['Untitled.md', 'untitled 2.md'])).toBe('Untitled 3.md');
    expect(uniqueSiblingName('New folder', ['New folder'])).toBe('New folder 2');

    const first = cloudDeterministicIdentity('p1');
    const second = pickFreshCloudModel([first]);
    expect(`${second.shape}:${second.color}`).not.toBe(`${first.shape}:${first.color}`);

    const { container } = render(<AdeFileTileIcon name="report.pdf" type="pdf" dark={false} />);
    expect(container.querySelector('.ade-file-tile-wrap')).toBeTruthy();
    expect(container.querySelector('.ade-tile-part-shadow')).toBeTruthy();
    expect(container.querySelector('.ade-tile-part-curl')).toBeTruthy();
    expect(container.querySelector('[data-tile-kind="pdf"]')).toBeTruthy();
  });

  it('renders canonical PuppyOne Gather/Relay/Dither LoadingMark, Spinner, and breathing skeletons', () => {
    resetWorkspacePreferencesForTests();
    const { container: areaC } = render(<AdeLoadingArea label="Connecting…" size="md" />);
    expect(areaC.querySelector('[data-loading-figure="gather"]')).toBeTruthy();
    expect(areaC.querySelectorAll('[data-loading-mark-unit]').length).toBe(3);

    const { container: inlineC } = render(<AdeLoadingMark layout="inline" size="xs" />);
    expect(inlineC.querySelector('[data-loading-figure="relay"]')).toBeTruthy();
    expect(inlineC.querySelector('[data-loading-mark-baton]')).toBeTruthy();

    setAdeLoadingStyle('dither');
    const { container: ditherC } = render(<AdeLoadingMark layout="area" size="md" />);
    expect(ditherC.querySelector('[data-loading-figure="blocks"]')).toBeTruthy();
    expect(ditherC.querySelector('canvas.po-dither-canvas')).toBeTruthy();
    resetWorkspacePreferencesForTests();

    const { container: skelC } = render(
      <>
        <AdeSidebarSkeleton />
        <AdeFilesSkeleton viewMode="icons" />
        <AdeSpinner size={12} />
      </>,
    );
    expect(skelC.querySelectorAll('[data-placeholder-shape]').length).toBeGreaterThan(10);
    expect(skelC.querySelector('svg.ade-rust-spinner')).toBeTruthy();

    const mask = buildOrderedDitherMask(8, 8, [{ x: 1, y: 1, width: 6, height: 6, radius: 1 }]);
    const pixels = new Uint8ClampedArray(8 * 8 * 4);
    paintOrderedDitherFrame(pixels, {
      cols: 8,
      rows: 8,
      mask,
      ink: [120, 120, 120, 200],
      light: ORDERED_DITHER_LIGHT,
      lightAt: () => 0.8,
    });
    const litPixels = Array.from({ length: 64 }, (_, i) => pixels[i * 4 + 3]).filter(a => a > 0).length;
    expect(litPixels).toBeGreaterThan(10);
  });
});
