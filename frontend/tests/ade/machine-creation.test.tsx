import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mutate } from 'swr';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdeWorkspaceShell } from '@/features/ade/AdeWorkspaceShell';
import { AdeMachinePool } from '@/features/ade/store/machinePool';
import { resetWorkspacePreferencesForTests, updateWorkspacePreferences } from '@/lib/workspacePreferences';
import type { ProjectInfo } from '@/lib/projectsApi';

// Exercise the real runtime, SWR cache, modal, sidebar, tray and selection effects.
const api = vi.hoisted(() => ({ create: vi.fn(), list: vi.fn(), raw: vi.fn(), update: vi.fn() }));
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'dark' }) }));
vi.mock('@/contexts/SupabaseAuthProvider', () => ({
  useAuth: () => ({ session: { access_token: 'test', user: { id: userId } }, userId, isAuthReady: true }),
}));
vi.mock('@/contexts/OrganizationContext', () => ({
  useOrganization: () => ({ orgs, currentOrg: orgs[0], isLoading: false }),
}));
vi.mock('@/lib/projectsApi', async original => ({
  ...(await original<typeof import('@/lib/projectsApi')>()),
  createProject: api.create, getProjects: api.list, updateProject: api.update,
}));
vi.mock('@/lib/apiClient', async original => ({
  ...(await original<typeof import('@/lib/apiClient')>()), apiRawRequest: api.raw, apiRequest: vi.fn(async () => []),
}));
vi.mock('@/features/ade/livery/LiveryBanner', () => ({ LiveryBanner: () => null }));
vi.mock('@/features/ade/drawer/ContextDrawer', () => ({ ContextDrawer: () => null }));
vi.mock('@/components/UserMenuPanel', () => ({ default: () => null }));

const org = { id: 'personal', type: 'personal', name: 'Personal' };
const team = { id: 'team', type: 'team', name: 'Team' };
let orgs = [org];
let userId = 'owner';
const existing = { id: 'alpha', org_id: org.id, name: 'Alpha' };
const bondi = { id: 'new', org_id: org.id, name: 'Bondi', updated_at: '2026-12-15T00:00:00Z' };
const catalogKey = ['projects', org.id, 'owner'];
const sidebar = () => screen.getByLabelText('Agent sidebar');
const active = () => sidebar().querySelector('[data-active-machine]')?.getAttribute('data-active-machine');
const progress = () => sidebar().querySelector('.ade-machine-creating-row, .ade-computer-tile-creating')!;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  resetWorkspacePreferencesForTests();
  updateWorkspacePreferences({ workspaceView: 'ade', leftSidebarLayout: 'default' });
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  orgs = [org];
  userId = 'owner';
  api.list.mockReset();
  api.update.mockReset();
  api.create.mockReset().mockResolvedValue(bondi);
  api.raw.mockReset().mockResolvedValue([]);
});

afterEach(() => vi.unstubAllGlobals());

async function create(projects: ProjectInfo[] = []) {
  api.list.mockResolvedValue(projects);
  await mutate(['projects', orgs[0]!.id, userId], projects, { revalidate: false });
  const view = render(<AdeWorkspaceShell initialView={projects.length > 0 ? 'computer' : 'home'} />);
  fireEvent.click(within(sidebar()).getByText(/New cloud machine/));
  const modal = within(screen.getByRole('dialog'));
  fireEvent.change(modal.getByRole('textbox'), { target: { value: 'Bondi' } });
  fireEvent.click(modal.getByText('Turn on Bondi'));
  fireEvent.click(modal.getByText('Keep working'));
  return view;
}

it('shows one non-enterable first machine whether the list or POST arrives first', async () => {
  const response = deferred<ProjectInfo>();
  const boot = deferred<string>();
  api.create.mockReturnValueOnce(response.promise);
  const wake = vi.spyOn(AdeMachinePool.prototype, 'ensureWorkbench').mockReturnValue(boot.promise);
  await create();
  const firstRow = progress();
  expect(firstRow).toBeTruthy();
  expect(screen.queryByText('No cloud computers here yet.')).toBeNull();
  await act(async () => { await mutate(catalogKey, [bondi], { revalidate: false }); });
  expect(within(sidebar()).getAllByText('Bondi')).toHaveLength(1);
  expect(active()).toBe('');
  await act(async () => response.resolve(bondi));
  expect(wake).toHaveBeenCalledWith(bondi.id);
  // A late list response must not remove the placeholder or lose the project at handoff.
  await act(async () => { await mutate(catalogKey, [], { revalidate: false }); });
  expect(progress()).toBe(firstRow);
  expect(within(sidebar()).getAllByText('Bondi')).toHaveLength(1);
  fireEvent.keyDown(window, { altKey: true, key: 'n' });
  expect(active()).toBe('');
  expect(document.querySelector('.ade-composer-textarea')).toBeNull();
  expect(api.raw.mock.calls.some(([url]) => url.includes('/new/host/sessions'))).toBe(false);
  fireEvent.click(firstRow);
  expect(screen.getByText('Turning on Bondi')).toBeTruthy();
  expect(active()).toBe('');
  await act(async () => boot.resolve('wb'));
  expect(active()).toBe(bondi.id);
  expect(progress()).toBeNull();
  expect(within(sidebar()).getAllByText('Bondi')).toHaveLength(1);
  expect(api.create).toHaveBeenCalledTimes(1);
});

it('keeps the same single status entry across layouts, collapsed rail and place picker without stealing focus', async () => {
  const boot = deferred<string>();
  const wake = vi.spyOn(AdeMachinePool.prototype, 'ensureWorkbench').mockReturnValue(boot.promise);
  await create([existing]);
  await waitFor(() => expect(wake).toHaveBeenCalledTimes(1));
  await act(async () => { await mutate(catalogKey, [bondi, existing], { revalidate: false }); });
  for (const layout of ['default', 'machine_sections', 'two_line', 'computer_grid', 'computer_rail'] as const) {
    act(() => { updateWorkspacePreferences({ leftSidebarLayout: layout }); });
    expect(sidebar().querySelectorAll('.ade-machine-creating-row, .ade-computer-tile-creating')).toHaveLength(1);
    expect(sidebar().querySelector('[data-ade-machine-header="new"], [role="tab"][aria-label="Bondi"]')).toBeNull();
    fireEvent.click(progress());
    expect(screen.getByText('Turning on Bondi')).toBeTruthy();
    fireEvent.click(screen.getByText('Keep working'));
    expect(active()).toBe(existing.id);
  }
  fireEvent.click(within(sidebar()).getByRole('button', { name: 'Hide sidebar' }));
  const rail = screen.getByLabelText('Collapsed sidebar');
  expect(rail.querySelectorAll('.ade-computer-tile-creating')).toHaveLength(1);
  expect(within(rail).getAllByRole('tab')).toHaveLength(1);
  fireEvent.click(within(rail).getByRole('button', { name: 'Show sidebar' }));
  fireEvent.click(document.querySelector('.ade-place-trigger')!);
  const menu = within(screen.getByRole('menu', { name: 'Where the Agent works' }));
  expect(menu.getAllByText('Bondi')).toHaveLength(1);
  expect(menu.getByText('Alpha').closest('button')?.dataset.selected).toBe('true');
  fireEvent.click(menu.getByText('Bondi'));
  fireEvent.click(screen.getByText('Keep working'));
  await act(async () => boot.resolve('wb'));
  expect(screen.getByText('Bondi is ready.')).toBeTruthy();
  expect(active()).toBe(existing.id);
  expect(progress()).toBeNull();
  expect(within(sidebar()).getByRole('tab', { name: 'Bondi' })).toBeTruthy();
});

it('preserves an existing same-name project and retries a failed wake on the original ID only', async () => {
  const wake = vi.spyOn(AdeMachinePool.prototype, 'ensureWorkbench')
    .mockResolvedValueOnce(null).mockResolvedValueOnce('wb');
  await create([{ ...existing, name: bondi.name }]);
  await within(sidebar()).findByText('Failed');
  expect(within(sidebar()).getAllByText('Bondi')).toHaveLength(2);
  expect(active()).toBe(existing.id);
  fireEvent.click(document.querySelector('.ade-place-trigger')!);
  const menu = within(screen.getByRole('menu', { name: 'Where the Agent works' }));
  fireEvent.click(menu.getByText('Failed'));
  fireEvent.click(screen.getByText('Retry'));
  await waitFor(() => expect(active()).toBe(bondi.id));
  expect(wake.mock.calls).toEqual([['new'], ['new']]);
  expect(api.create).toHaveBeenCalledTimes(1);
  expect(within(sidebar()).getAllByText('Bondi')).toHaveLength(2);
});

it('keeps the existing computer without presenting a retry for a non-retryable start refusal', async () => {
  vi.spyOn(AdeMachinePool.prototype, 'ensureWorkbench').mockResolvedValue(null);
  vi.spyOn(AdeMachinePool.prototype, 'getComputeState').mockReturnValue({ status: 'failed', message: 'Plan required', retryable: false });
  await create();
  await within(sidebar()).findByText('Failed');
  fireEvent.click(progress());
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByText('Plan required')).toBeTruthy();
  expect(dialog.queryByText('Retry')).toBeNull();
  expect(api.create).toHaveBeenCalledOnce();
});

it('replays the same idempotency key only when project creation itself is uncertain', async () => {
  api.create.mockRejectedValueOnce(new Error('response lost'));
  const wake = vi.spyOn(AdeMachinePool.prototype, 'ensureWorkbench').mockResolvedValue('wb');
  await create();
  await within(sidebar()).findByText('Failed');
  fireEvent.click(progress());
  expect(screen.getByText('response lost')).toBeTruthy();
  fireEvent.click(screen.getByText('Retry'));
  await waitFor(() => expect(active()).toBe(bondi.id));
  expect(api.create).toHaveBeenCalledTimes(2);
  expect(api.create.mock.calls[0]![0].idempotencyKey).toBeTruthy();
  expect(api.create.mock.calls[1]).toEqual(api.create.mock.calls[0]);
  expect(wake).toHaveBeenCalledTimes(1);
});

it('keeps a background creation in its original organization without changing focus', async () => {
  const boot = deferred<string>();
  const wake = vi.spyOn(AdeMachinePool.prototype, 'ensureWorkbench').mockReturnValue(boot.promise);
  orgs = [org, team];
  const view = await create([existing]);
  await waitFor(() => expect(wake).toHaveBeenCalledTimes(1));
  expect(api.create.mock.calls[0]![0].orgId).toBe(org.id);
  expect(api.list).not.toHaveBeenCalledWith(team.id);
  orgs = [team, org];
  api.list.mockResolvedValue([]);
  view.rerender(<AdeWorkspaceShell />);
  await act(async () => boot.resolve('wb'));
  expect(progress()).toBeNull();
  expect(within(sidebar()).queryByText('Bondi')).toBeNull();
  expect(within(sidebar()).queryByText('Alpha')).toBeNull();
  orgs = [org, team];
  view.rerender(<AdeWorkspaceShell />);
  expect(within(sidebar()).getAllByText('Bondi')).toHaveLength(1);
  expect(within(sidebar()).getByText('Alpha')).toBeTruthy();
  expect(wake).toHaveBeenCalledTimes(1);
});

it('never offers another organization when the current membership cannot create', async () => {
  orgs = [Object.assign({}, team, { role: 'viewer', can_create_projects: false }), org];
  api.list.mockResolvedValue([]);
  render(<AdeWorkspaceShell initialView="home" />);
  fireEvent.click(within(sidebar()).getByText(/New cloud machine/));
  const modal = within(screen.getByRole('dialog'));
  expect(modal.queryByRole('combobox')).toBeNull();
  expect(modal.getByText(/can’t create a computer/)).toBeTruthy();
  expect(modal.queryByText('Personal')).toBeNull();
  fireEvent.click(modal.getByText(/Turn on /));
  expect(api.create).not.toHaveBeenCalled();
});

it('retries private setup on the bound ID rather than creating or waking a second project', async () => {
  orgs = [team];
  const project = { ...bondi, org_id: team.id };
  api.create.mockResolvedValue(project);
  api.update.mockRejectedValueOnce(new Error('setup unavailable')).mockResolvedValueOnce(project);
  const wake = vi.spyOn(AdeMachinePool.prototype, 'ensureWorkbench').mockResolvedValue('wb');
  await create();
  await within(sidebar()).findByText('Failed');
  expect(wake).not.toHaveBeenCalled();
  fireEvent.click(progress());
  fireEvent.click(screen.getByText('Retry'));
  await waitFor(() => expect(active()).toBe(project.id));
  expect(api.update.mock.calls).toEqual(Array(2).fill([project.id, { visibility: 'private' }]));
  expect(api.create).toHaveBeenCalledTimes(1);
  expect(wake.mock.calls).toEqual([[project.id]]);
});

it('ignores a late create response from a previous signed-in account', async () => {
  const response = deferred<ProjectInfo>();
  api.create.mockReturnValueOnce(response.promise);
  const wake = vi.spyOn(AdeMachinePool.prototype, 'ensureWorkbench');
  const view = await create();
  userId = 'other';
  view.rerender(<AdeWorkspaceShell />);
  await act(async () => response.resolve(bondi));
  expect(progress()).toBeNull();
  expect(within(sidebar()).queryByText('Bondi')).toBeNull();
  expect(wake).not.toHaveBeenCalled();
});


it('stops before configuring or waking a computer created in a different organization', async () => {
  api.create.mockResolvedValue({ ...bondi, org_id: team.id });
  const wake = vi.spyOn(AdeMachinePool.prototype, 'ensureWorkbench');
  await create();
  await within(sidebar()).findByText('Failed');
  expect(wake).not.toHaveBeenCalled();
  expect(api.update).not.toHaveBeenCalled();
  expect(active()).toBe('');
});

it('does not reuse the previous account’s catalog for the same organization', async () => {
  const pending = deferred<ProjectInfo[]>();
  api.list.mockReturnValue(pending.promise);
  await mutate(catalogKey, [existing], { revalidate: false });
  const view = render(<AdeWorkspaceShell initialView="computer" />);
  await within(sidebar()).findByText('Alpha');
  userId = 'second-account';
  view.rerender(<AdeWorkspaceShell initialView="computer" />);
  expect(within(sidebar()).queryByText('Alpha')).toBeNull();
  await act(async () => pending.resolve([]));
  expect(within(sidebar()).queryByText('Alpha')).toBeNull();
});
