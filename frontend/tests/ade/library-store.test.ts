import { beforeEach, describe, expect, it } from 'vitest';
import { AdeLibraryStore, isCardListed } from '@/features/ade/store/libraryStore';
import { countLeaves } from '@/features/ade/store/paneTree';

function makeRemote(id: string, title: string, visibility: 'private' | 'project' = 'project') {
  return {
    id,
    agent_id: 'agent-1',
    title,
    mode: 'cloud_pi' as const,
    visibility,
    owner_user_id: 'user-a',
    owner_name: 'Alice',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T01:00:00Z',
  };
}

describe('AdeLibraryStore', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('maintains a single global unsent blank draft, never lists/persists it, and cleans it up on selectCard', () => {
    const store = new AdeLibraryStore('test-blank');
    const first = store.createBlankCard('proj-1', null);
    expect(isCardListed(first)).toBe(false);
    const gen1 = store.getSnapshot().active.generation;

    // Clicking New chat on another machine rehomes the single unsent draft in-place
    const rehomed = store.createBlankCard('proj-2', null);
    expect(rehomed.id).toBe(first.id);
    expect(rehomed.projectId).toBe('proj-2');
    expect(store.getSnapshot().cards.filter(c => !isCardListed(c))).toHaveLength(1);
    expect(store.getSnapshot().active.generation).toBeGreaterThan(gen1);

    // Persisted storage NEVER contains unsent blank cards
    const rehydrated = new AdeLibraryStore('test-blank');
    expect(rehydrated.getSnapshot().cards).toHaveLength(0);

    // Selecting a started card discards the untouched blank draft
    store.mergeRemoteSessions('proj-1', [makeRemote('rem-1', 'Started chat')]);
    const listed = store.getSnapshot().cards.find(isCardListed)!;
    store.selectCard(listed.id);
    expect(store.getSnapshot().cards.filter(c => !isCardListed(c))).toHaveLength(0);
  });

  it('merges remote sessions, enforces dismissedCloud tombstones, and preserves user order', () => {
    const store = new AdeLibraryStore('test-merge');
    store.mergeRemoteSessions('proj-1', [makeRemote('remote-1', 'First team thread', 'project')]);
    expect(store.getSnapshot().cards).toHaveLength(1);
    expect(store.getSnapshot().cards[0]?.sessions[0]?.visibility).toBe('project');

    // Re-merging updates metadata in place and appends new sessions to the back
    store.mergeRemoteSessions('proj-1', [
      makeRemote('remote-1', 'Renamed thread', 'private'),
      makeRemote('remote-2', 'Second thread', 'project'),
    ]);
    expect(store.getSnapshot().cards).toHaveLength(2);
    expect(store.getSnapshot().cards[0]?.sessions[0]?.title).toBe('Renamed thread');
    expect(store.getSnapshot().cards[1]?.sessions[0]?.title).toBe('Second thread');

    // Deleting a cloud card records a tombstone so future polls NEVER resurrect it
    const toDelete = store.getSnapshot().cards[0]!;
    store.deleteCard(toDelete.id);
    store.mergeRemoteSessions('proj-1', [
      makeRemote('remote-1', 'Renamed thread', 'private'),
      makeRemote('remote-2', 'Second thread', 'project'),
    ]);
    const listedIds = store
      .getSnapshot()
      .cards.filter(isCardListed)
      .map(c => c.sessions[0]?.remoteSessionId);
    expect(listedIds).toEqual(['remote-2']);
  });

  it('auto-folds inactive machines unless explicitly toggled by the user', () => {
    const store = new AdeLibraryStore('test-autofold');
    store.createBlankCard('proj-1', null);
    expect(store.isMachineFolded('proj-1')).toBe(false);
    expect(store.isMachineFolded('proj-2')).toBe(true);

    // Switching active machine automatically folds proj-1 and expands proj-2
    store.createBlankCard('proj-2', null);
    expect(store.isMachineFolded('proj-1')).toBe(true);
    expect(store.isMachineFolded('proj-2')).toBe(false);

    // Explicit chevron toggle overrides auto-fold
    store.setMachineFolded('proj-1', false);
    expect(store.isMachineFolded('proj-1')).toBe(false);
  });

  it('preserves started chats on pane close (never deletes them) and deletes space cards on deleteSpace', () => {
    const store = new AdeLibraryStore('test-close-and-space');
    store.mergeRemoteSessions('proj-1', [makeRemote('rem-1', 'Important chat')]);
    const started = store.getSnapshot().cards.find(isCardListed)!;
    store.selectCard(started.id);

    // Closing the standalone pane keeps the started chat listed and opens a blank launcher
    store.closeSessionPane(started.id, started.sessions[0]!.id);
    expect(store.getSnapshot().cards.filter(isCardListed)).toHaveLength(1);
    expect(store.getSnapshot().active.cardId).not.toBe(started.id);

    // Multi-pane splits, combining, extracting, and deleteSpace (removes space + its cards)
    const space = store.createSessionGroup('proj-1', 'Design', started.id);
    expect(store.getSnapshot().cards.find(c => c.id === started.id)?.spaceId).toBe(space.id);

    const added = store.splitSession(started.id, started.sessions[0]!.id, 'horizontal');
    expect(added).not.toBeNull();
    expect(countLeaves(store.getSnapshot().cards.find(c => c.id === started.id)!.layout)).toBe(2);

    store.extractPaneToCard(started.id, added!.id, null);
    const extracted = store.getSnapshot().cards.find(c => c.sessions[0]?.id === added!.id)!;
    store.combineCards(started.id, extracted.id, 'vertical');
    expect(countLeaves(store.getSnapshot().cards.find(c => c.id === started.id)!.layout)).toBe(2);

    store.deleteSessionGroup(space.id);
    expect(store.getSnapshot().spaces).toHaveLength(0);
    expect(store.getSnapshot().cards.filter(isCardListed)).toHaveLength(0);
  });

  it('tracks Files back/forward navigation and forwardFile re-entry from Preview', () => {
    const store = new AdeLibraryStore('test-nav');
    store.navigateDir('docs');
    store.navigateDir('docs/specs');
    expect(store.getSnapshot().drawer.currentDir).toBe('docs/specs');

    store.openPreview({ projectId: 'proj-1', path: 'docs/specs/ade.md', name: 'ade.md' });
    expect(store.getSnapshot().drawer.surface).toBe('preview');

    store.goBackDir();
    expect(store.getSnapshot().drawer.surface).toBe('files');
    expect(store.getSnapshot().drawer.forwardFile?.name).toBe('ade.md');

    store.goForwardDir();
    expect(store.getSnapshot().drawer.surface).toBe('preview');
    expect(store.getSnapshot().drawer.preview?.name).toBe('ade.md');
  });
});

it('loads a legacy sidebar and preserves its groups across an account switch and downgrade', () => {
  const key = 'puppyone_ade_library_v1:old-account';
  const original = { id: 'group-1', name: 'Build', projectId: 'pc-1', folded: true };
  localStorage.setItem(key, JSON.stringify({ spaces: [original], cards: [], lastProjectId: 'pc-1' }));
  const store = new AdeLibraryStore('old-account');
  expect(store.getSnapshot().restoredProjectId).toBe('pc-1');
  store.renameSessionGroup('group-1', 'Docs');
  store.createSessionGroup('pc-2', 'Docs');
  expect(new AdeLibraryStore('other-account').getSnapshot().spaces).toEqual([]);
  const saved = JSON.parse(localStorage.getItem(key)!);
  expect(saved.spaces).toHaveLength(2);
  expect(saved.spaces).toContainEqual({ ...original, name: 'Docs' });
  expect(new AdeLibraryStore('old-account').getSnapshot().spaces).toEqual(saved.spaces);
});
