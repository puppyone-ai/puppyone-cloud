import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectInfo } from '@/lib/projectsApi';
import { useCloudAppearanceSync } from '@/features/ade/store/appearanceSync';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';

const api = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock('@/lib/projectsApi', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/projectsApi')>()),
  updateProject: api.update,
}));

const project = (over: Partial<ProjectInfo>): ProjectInfo => ({
  id: 'p1',
  name: 'Trash can',
  capabilities: ['project.settings.manage'],
  ...over,
});

describe('useCloudAppearanceSync', () => {
  it('takes the cloud look and saves the person’s change back', async () => {
    api.update.mockResolvedValue(project({}));
    const library = new AdeLibraryStore('sync-1');
    const appearance = { version: 1, shape: 'nextcube', color: '#618F78', banner: { kind: 'neutral' }, extra: 1 };
    renderHook(() => useCloudAppearanceSync(library, [project({ appearance })]));
    expect(library.resolveIdentity('p1')).toMatchObject({ shape: 'nextcube', color: 0x618f78, banner: { kind: 'neutral' } });

    library.setIdentity('p1', { ...library.resolveIdentity('p1'), shape: 'lisa' });
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    expect(api.update).toHaveBeenCalledWith('p1', {
      appearance: { version: 1, shape: 'lisa', color: '#618F78', banner: { kind: 'neutral' }, extra: 1 },
    });
  });

  it('does not save for members who cannot manage the machine', () => {
    api.update.mockClear();
    const library = new AdeLibraryStore('sync-2');
    renderHook(() => useCloudAppearanceSync(library, [project({ capabilities: [] })]));
    library.setIdentity('p1', { ...library.resolveIdentity('p1'), shape: 'lisa' });
    expect(api.update).not.toHaveBeenCalled();
  });
});
