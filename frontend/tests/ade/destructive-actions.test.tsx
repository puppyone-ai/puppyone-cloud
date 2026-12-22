import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DrawerFilesBrowser } from '@/features/ade/drawer/DrawerFilesBrowser';
import { SidebarContextMenu } from '@/features/ade/sidebar/SidebarMenus';
import type { ContextMenuState } from '@/features/ade/sidebar/sidebarHelpers';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';
import { AdeMachinePool } from '@/features/ade/store/machinePool';
import { session } from '../agent/fixtures';

const ports = vi.hoisted(() => ({
  runtime: {} as Record<string, unknown>,
  files: { listDir: vi.fn(), removeFile: vi.fn() },
}));
vi.mock('@/features/ade/store/adeRuntime', () => ({ useAdeRuntime: () => ports.runtime }));
vi.mock('@/features/ade/drawer/AdeFilesProvider', () => ({ useAdeFilesStatus: () => ({ mode: 'live' }) }));
vi.mock('@/lib/hooks/useWorkspaceFiles', () => ({ useWorkspaceFiles: () => ({
  files: ports.files, workspace: { state: 'running' }, identity: 'main', revision: 1,
}) }));

let library: AdeLibraryStore;
let pool: AdeMachinePool;
const alpha = { id: 'alpha', name: 'Alpha', canManage: true, canWrite: true, canDelete: true };
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  library = new AdeLibraryStore('destructive');
  pool = new AdeMachinePool(library);
  ports.runtime = {
    library, pool, getIdentity: (id: string) => library.resolveIdentity(id), getSessionStatus: () => null,
    machines: [alpha], activeMachine: alpha, libraryState: library.getSnapshot(),
  };
  ports.files.listDir.mockReset().mockResolvedValue({ nodes: [
    { id: 'notes', path: 'team/notes', name: 'notes', type: 'folder', children_count: 3 },
  ] });
  ports.files.removeFile.mockReset();
});
afterEach(() => pool.dispose());

function menu(target: ContextMenuState) {
  ports.runtime.libraryState = library.getSnapshot();
  const onRequestDeleteMachine = vi.fn();
  render(<SidebarContextMenu menu={target} onRequestDeleteMachine={onRequestDeleteMachine}
    onRequestShare={vi.fn()} onClose={vi.fn()} onOpenCustomize={vi.fn()} onStartRename={vi.fn()} onAddToChat={vi.fn()} />);
  return onRequestDeleteMachine;
}

it.each(['running', 'waiting'])('blocks deleting a chat with a %s sibling pane', status => {
  library.mergeRemoteSessions('alpha', [session]);
  const card = library.getSnapshot().cards[0]!;
  const sibling = library.splitSession(card.id, card.focusedSessionId, 'horizontal')!;
  ports.runtime.getSessionStatus = (id: string) => id === sibling.id ? status : null;
  menu({ kind: 'card', cardId: card.id, x: 0, y: 0 });
  const button = screen.getByRole('menuitem', { name: /Delete/ }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(library.getSnapshot().cards[0]?.sessions).toHaveLength(2);
  expect(library.getSnapshot().dismissedCloud).toEqual([]);
});

it('blocks deleting a space if any of its chats is waiting for input', () => {
  library.mergeRemoteSessions('alpha', [session, { ...session, id: 'another' }]);
  const [first, second] = library.getSnapshot().cards;
  const space = library.createSessionGroup('alpha', 'Notes', first!.id);
  library.moveCardToSpace(second!.id, space.id);
  ports.runtime.getSessionStatus = (id: string) => id === second!.focusedSessionId ? 'waiting' : null;
  menu({ kind: 'space', spaceId: space.id, x: 0, y: 0 });
  const button = screen.getByRole('menuitem', { name: /Delete group/ }) as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(library.getSnapshot().spaces).toEqual([space]);
  expect(library.getSnapshot().cards).toHaveLength(2);
});

it('dismissing a chat survives restart and sync without hiding the same session id on another machine', () => {
  library.mergeRemoteSessions('alpha', [session]);
  library.mergeRemoteSessions('bravo', [session]);
  const card = library.getSnapshot().cards.find(c => c.projectId === 'alpha')!;
  library.selectCard(card.id);
  menu({ kind: 'card', cardId: card.id, x: 0, y: 0 });
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
  const restored = new AdeLibraryStore('destructive');
  restored.mergeRemoteSessions('alpha', [session]);
  restored.mergeRemoteSessions('bravo', [session]);
  const copies = restored.getSnapshot().cards.filter(c => c.sessions.some(s => s.remoteSessionId === session.id));
  expect(copies.map(c => c.projectId)).toEqual(['bravo']);
});

it('does not expose machine deletion without permission', () => {
  ports.runtime.machines = [{ ...alpha, canDelete: false }];
  menu({ kind: 'machine', projectId: 'alpha', x: 0, y: 0 });
  expect(screen.getByRole('menu')).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: /Delete computer/ })).toBeNull();
});

async function fileMenu() {
  render(<DrawerFilesBrowser projectId="alpha" />);
  fireEvent.contextMenu(await screen.findByText('notes'));
  return screen.findByRole('menu');
}

async function confirmFolder() {
  const menu = await fileMenu();
  fireEvent.click(within(menu).getByRole('menuitem', { name: /Delete/ }));
  const dialog = screen.getByRole('dialog', { name: 'Delete item' });
  expect(dialog.textContent).toContain('notes');
  expect(dialog.textContent).toContain('All files inside');
  expect(ports.files.removeFile).not.toHaveBeenCalled();
  return dialog;
}

it.each([
  ['reader', { ...alpha, canManage: false, canWrite: false }],
  ['settings manager without write', { ...alpha, canWrite: false }],
  ['unknown machine', null],
  ['changed machine', { ...alpha, id: 'bravo' }],
] as const)('does not expose writes to %s via menus, upload or drop', async (_, machine) => {
  ports.runtime.activeMachine = machine;
  const menu = await fileMenu();
  expect(within(menu).queryByRole('menuitem', { name: /Delete|Rename|Upload/ })).toBeNull();
  expect(document.querySelector('input[type=file]:not(:disabled)')).toBeNull();
  const browser = document.querySelector('.ade-files-browser')!;
  fireEvent.dragOver(browser, { dataTransfer: { types: ['Files'] } });
  expect(browser.getAttribute('data-drop-active')).toBe('false');
  const getFile = vi.fn();
  fireEvent.drop(browser, { dataTransfer: { types: ['Files'], items: [{ kind: 'file', getAsFile: getFile }] } });
  expect(getFile).not.toHaveBeenCalled();
});

it('content writers need no settings-management permission to edit files', async () => {
  ports.runtime.activeMachine = { ...alpha, canManage: false };
  await confirmFolder();
});

it.each(['revoked', 'switched', 'changed directory', 'escape'])('invalidates destructive confirmation on %s', async op => {
  const view = render(<DrawerFilesBrowser projectId="alpha" />);
  fireEvent.contextMenu(await screen.findByText('notes'));
  fireEvent.click(await screen.findByRole('menuitem', { name: /Delete/ }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  if (op === 'escape') fireEvent.keyDown(window, { key: 'Escape' });
  if (op === 'revoked') ports.runtime.activeMachine = { ...alpha, canWrite: false };
  if (op === 'switched') ports.runtime.activeMachine = { ...alpha, id: 'bravo' };
  if (op === 'changed directory') {
    library.navigateDir('elsewhere');
    ports.runtime.libraryState = library.getSnapshot();
  }
  view.rerender(<DrawerFilesBrowser projectId={op === 'switched' ? 'bravo' : 'alpha'} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(ports.files.removeFile).not.toHaveBeenCalled();
});

it.each(['cancel', 'backdrop'])('dismisses the folder confirmation via %s without deleting anything', async action => {
  const dialog = await confirmFolder();
  fireEvent.click(action === 'cancel' ? within(dialog).getByText('Cancel') : dialog.parentElement!);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(ports.files.removeFile).not.toHaveBeenCalled();
});

it('confirms only the selected folder once and cannot dismiss the dialog mid-delete', async () => {
  let finish!: () => void;
  ports.files.removeFile.mockReturnValueOnce(new Promise<void>(done => { finish = done; }));
  const dialog = await confirmFolder();
  const submit = within(dialog).getByRole('button', { name: 'Delete' }) as HTMLButtonElement;
  fireEvent.click(submit);
  expect(submit.disabled).toBe(true);
  fireEvent.click(submit);
  fireEvent.click(within(dialog).getByText('Cancel'));
  fireEvent.click(dialog.parentElement!);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(ports.files.removeFile.mock.calls).toEqual([['alpha', 'team/notes']]);
  await act(async () => finish());
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(ports.files.listDir).toHaveBeenCalledTimes(2);
});

it('leaves the folder intact on failure and lets the user retry explicitly', async () => {
  ports.files.removeFile.mockRejectedValueOnce(new Error('Could not remove folder'));
  const dialog = await confirmFolder();
  fireEvent.click(within(dialog).getByText('Delete'));
  expect(await screen.findByText('Could not remove folder')).toBeTruthy();
  expect(ports.files.removeFile).toHaveBeenCalledTimes(1);
  fireEvent.click(within(dialog).getByText('Delete'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(ports.files.removeFile.mock.calls).toEqual([['alpha', 'team/notes'], ['alpha', 'team/notes']]);
});
