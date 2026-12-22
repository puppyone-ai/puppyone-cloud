import { beforeEach, expect, it } from 'vitest';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';
import { deduplicateCardThreads, isCardListed } from '@/features/ade/store/libraryPersistence';
import { listLeafSessionIds } from '@/features/ade/store/paneTree';
import { session } from '../agent/fixtures';

let library: AdeLibraryStore;
const state = () => library.getSnapshot();
const remote = (id: string) => ({ ...session, id });
const preview = (projectId: string) => ({ projectId, path: 'src/报告 #1.txt', name: '报告 #1.txt' });
beforeEach(() => {
  localStorage.clear();
  library = new AdeLibraryStore('state-machine');
  for (const project of ['a', 'b']) library.mergeRemoteSessions(project, ['1', '2', '3'].map(remote));
  library.selectCard(state().cards[0]!.id);
});

function verify(expected: Map<string, string>) {
  const { active, cards } = state();
  const seen = new Set<string>();
  const actual = new Map<string, string>();
  for (const card of cards) {
    const leaves = listLeafSessionIds(card.layout);
    expect(leaves.length).toBeGreaterThan(0);
    expect(leaves.length).toBeLessThanOrEqual(6);
    expect(leaves).toContain(card.focusedSessionId);
    expect(leaves.sort()).toEqual(card.sessions.map(s => s.id).sort());
    for (const s of card.sessions) {
      expect(seen.has(s.id)).toBe(false);
      seen.add(s.id);
      expect(s.projectId).toBe(card.projectId);
      if (s.remoteSessionId) actual.set(s.id, `${s.projectId}/${s.remoteSessionId}`);
    }
  }
  expect(actual).toEqual(expected);
  expect(new Set(actual.values()).size).toBe(actual.size);
  if (active.cardId) expect(cards.find(c => c.id === active.cardId)).toMatchObject({
    projectId: active.projectId, focusedSessionId: active.focusedSessionId,
  });
}

// Track the ownership ledger separately from the layout. The same seed replays by index,
// independent of clock and random UUIDs. Never derive the expected survivors from a moved tree.
it.each([1, 42, 47, 313, 997, 0xade, 65537, 90001])('preserves every started conversation (seed %i)', seed => {
  const expected = new Map(state().cards.map(c => [c.focusedSessionId, `${c.projectId}/${c.sessions[0]!.remoteSessionId}`]));
  let n = seed;
  const pick = (length: number) => ((n = (Math.imul(n, 1664525) + 1013904223) >>> 0) >>> 8) % length;
  const trace: string[] = [];
  for (let step = 0; step < 100; step++) {
    const cards = state().cards.filter(isCardListed);
    const i = pick(cards.length);
    const j = pick(cards.length);
    const a = cards[i]!;
    const b = cards[j]!;
    const k = pick(a.sessions.length);
    const id = a.sessions[k]!.id;
    const op = pick(10);
    trace.push(`${op}(${i},${j},${k})`);
    try {
      switch (op) {
        case 0: library.selectCard(a.id, id); break;
        case 1: library.focusSessionPane(a.id, id); break;
        case 2: library.combineCards(a.id, b.id, id, 'left'); break;
        case 3: library.combinePaneIntoCard(a.id, id, b.id); break;
        case 4: library.extractPaneToCard(a.id, id, null, b.id, true); break;
        case 5: library.movePane(a.id, id, a.focusedSessionId, 'top'); break;
        case 6: library.closeSessionPane(a.id, id); break;
        case 7: library.setSplitRatio(a.id, [], pick(15) / 10); break;
        case 8: library = new AdeLibraryStore('state-machine'); break;
        case 9: {
          const next = library.splitSession(a.id, id, 'vertical');
          if (!next) break;
          const name = `new-${step}`;
          library.bindRemoteSession(a.id, next.id, { remoteSessionId: name, agentId: 'bot', title: name });
          expected.set(next.id, `${a.projectId}/${name}`);
        }
      }
      verify(expected);
    } catch (cause) {
      throw new Error(`seed=${seed} step=${step}: ${trace.join(' ')}\n${String(cause)}`, { cause });
    }
  }
});

it.each(['split', 'focus', 'select', 'move-source', 'move-target', 'close', 'combine'])('ignores a stale %s after another pane moved away', op => {
  const [a, b] = state().cards;
  const id = a!.focusedSessionId;
  const stale = b!.focusedSessionId;
  const before = state();
  switch (op) {
    case 'split': expect(library.splitSession(a!.id, stale, 'horizontal')).toBeNull(); break;
    case 'focus': library.focusSessionPane(a!.id, stale); break;
    case 'select': library.selectCard(a!.id, stale); break;
    case 'move-source': library.movePane(a!.id, stale, id, 'right'); break;
    case 'move-target': library.splitSession(a!.id, id, 'vertical'); {
      const split = state();
      library.movePane(a!.id, id, stale, 'left');
      expect(state()).toEqual(split);
      return;
    }
    case 'close': library.closeSessionPane(a!.id, stale); break;
    case 'combine': expect(library.combineCards(a!.id, b!.id, stale, 'bottom')).toBe(false); break;
  }
  expect(state()).toEqual(before);
});

it.each(['left', 'right', 'top', 'bottom'] as const)('a seventh pane cannot evict an existing pane at %s', edge => {
  const [a, b] = state().cards;
  for (let i = 0; i < 5; i++) expect(library.splitSession(a!.id, a!.focusedSessionId, 'horizontal')).not.toBeNull();
  const before = state();
  expect(library.combineCards(a!.id, b!.id, a!.focusedSessionId, edge)).toBe(false);
  expect(library.combinePaneIntoCard(b!.id, b!.focusedSessionId, a!.id)).toBe(false);
  expect(library.splitSession(a!.id, a!.focusedSessionId, 'vertical')).toBeNull();
  expect(state()).toEqual(before);
});

it.each(['switch', 'remove', 'split', 'combine', 'extract'])('resets file history when %s changes the active machine', action => {
  const [b, c] = state().cards.filter(card => card.projectId === 'b');
  const id = b!.focusedSessionId;
  library.openPreview(preview('a'));
  library.goBackDir();
  switch (action) {
    case 'switch': library.selectCard(b!.id); break;
    case 'remove': library.removeMachine('a'); break;
    case 'split': library.splitSession(b!.id, id, 'horizontal'); break;
    case 'combine': library.combineCards(b!.id, c!.id); break;
    case 'extract': library.splitSession(b!.id, id, 'vertical'); library.selectCard(state().cards[0]!.id);
      library.openPreview(preview('a')); library.extractPaneToCard(b!.id, id); break;
  }
  expect(state().active.projectId).toBe('b');
  library.goForwardDir();
  library.openPreview(preview('a')); // late completion of an earlier file operation
  expect(state().drawer).toMatchObject({ preview: null, forwardFile: null, currentDir: '', dirHistory: [''] });
  library.openPreview(preview('b'));
  expect(state().drawer.preview).toEqual(preview('b'));
});

it('retargeting one blank pane detaches it without reassigning a started sibling', () => {
  const a = state().cards[0]!;
  const split = library.splitSession(a.id, a.focusedSessionId, 'horizontal')!;
  library.retargetBlankSession(a.id, split.id, 'b');
  const target = state().cards.find(c => c.id === state().active.cardId)!;
  expect(target.projectId).toBe('b');
  expect(target.sessions.map(s => s.id)).toEqual([split.id]);
  expect(state().cards.find(c => c.id === a.id)?.sessions).toEqual(a.sessions);
});

it('sync winning the race against a receipt does not create a second owner for the turn', () => {
  const blank = library.createBlankCard('a');
  library.mergeRemoteSessions('a', [remote('submitted')]);
  library.bindRemoteSession(blank.id, blank.focusedSessionId, { remoteSessionId: 'submitted', agentId: 'bot', title: 'sent' });
  const matches = state().cards.flatMap(c => c.sessions).filter(s => s.remoteSessionId === 'submitted');
  expect(matches.map(s => s.id)).toEqual([blank.focusedSessionId]);
});

it('de-duplicating a persisted split also repairs focus and prunes the missing leaf', () => {
  const [a, b] = state().cards;
  library.combineCards(a!.id, b!.id);
  const combined = state().cards[0]!;
  const duplicate = { ...b!, sessions: [{ ...b!.sessions[0]!, id: 'first' }], focusedSessionId: 'first',
    layout: { kind: 'leaf' as const, sessionId: 'first' } };
  const repaired = deduplicateCardThreads([duplicate, { ...combined, focusedSessionId: b!.focusedSessionId }])[1]!;
  expect(repaired.sessions).toEqual(a!.sessions);
  expect(listLeafSessionIds(repaired.layout)).toEqual([a!.focusedSessionId]);
  expect(repaired.focusedSessionId).toBe(a!.focusedSessionId);
});

it('keeps 1,000 sidebar sessions in order across duplicate pages and reload', () => {
  const batch = Array.from({ length: 1000 }, (_, i) => remote(`large-${i}`));
  library.mergeRemoteSessions('large', batch);
  library.mergeRemoteSessions('large', [...batch].reverse());
  const ids = new AdeLibraryStore('state-machine').getSnapshot().cards.filter(c => c.projectId === 'large')
    .map(c => c.sessions[0]!.remoteSessionId);
  expect(ids).toEqual(batch.map(s => s.id));
});

it('isolates URLs and remembers the directory and focused split independently for each computer', () => {
  const a = state().cards[1]!;
  library.selectCard(a.id);
  const pane = library.splitSession(a.id, a.focusedSessionId, 'horizontal')!;
  library.focusSessionPane(a.id, pane.id);
  library.navigateDir('src');
  library.navigateDir('src/lib');
  library.openBrowserUrl('https://example.org/a');
  library.ensureActiveProject('b');
  expect(state().drawer).toMatchObject({ browserUrl: null, surface: 'files', currentDir: '' });
  library.navigateDir('docs');
  library.ensureActiveProject('a');
  expect(state().active).toMatchObject({ cardId: a.id, focusedSessionId: pane.id });
  expect(state().drawer).toMatchObject({ browserUrl: null, surface: 'files', currentDir: 'src/lib' });
  library.goBackDir();
  expect(state().drawer.currentDir).toBe('src');
  library.ensureActiveProject('b');
  expect(state().drawer.currentDir).toBe('docs');
});

it('restores recent listed cards after refresh without persisting the temporary browser or blank session', () => {
  const second = state().cards.filter(c => c.projectId === 'a')[1]!;
  library.selectCard(second.id);
  library.openBrowserUrl('https://example.org/?private=value');
  library.ensureActiveProject('b');
  library = new AdeLibraryStore('state-machine');
  library.ensureActiveProject('a');
  expect(state().active.cardId).toBe(second.id);
  expect(state().drawer.browserUrl).toBeNull();
  expect(localStorage.getItem('puppyone_ade_library_v1:state-machine')).not.toContain('private=value');
});

it.each(['untouched', 'typing', 'new chat'])('only restores late history over an untouched automatic launcher (%s)', intent => {
  library.ensureActiveProject('cold');
  const blank = state().active;
  if (intent === 'typing') library.setDraftPresent(blank.focusedSessionId!, true);
  if (intent === 'new chat') library.createBlankCard('cold');
  library.mergeRemoteSessions('cold', [remote('first')]);
  const active = state().cards.find(card => card.id === state().active.cardId)!;
  if (intent === 'untouched') expect(active.sessions[0]!.remoteSessionId).toBe('first');
  else expect(active.id).toBe(blank.cardId);
});
