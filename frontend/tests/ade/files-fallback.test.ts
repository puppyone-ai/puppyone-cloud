import { describe, expect, it, vi } from 'vitest';
import type { FileClient } from '@/lib/workspaceFiles';
import { createDrawerFileClient } from '@/features/ade/drawer/AdeFilesProvider';

const mocks = vi.hoisted(() => ({
  publishedListDir: vi.fn(),
  publishedReadFile: vi.fn(),
  publishedWriteFile: vi.fn(),
}));

vi.mock('@/lib/workspaceFiles', () => ({
  workspaceEndpoint: (project: string) => `/api/v1/projects/${project}/workbench`,
  publishedFiles: {
    listDir: mocks.publishedListDir,
    readFile: mocks.publishedReadFile,
    stat: vi.fn(),
    fetchRawBlob: vi.fn(),
    writeFile: mocks.publishedWriteFile,
    writeBinaryFile: vi.fn(),
    mkdir: vi.fn(),
    moveFile: vi.fn(),
    removeFile: vi.fn(),
    bulkRemoveFiles: vi.fn(),
    downloadNode: vi.fn(),
  },
}));

type MockedClient = { [K in keyof FileClient]: ReturnType<typeof vi.fn> };

function liveClient(): MockedClient {
  return {
    listDir: vi.fn(),
    readFile: vi.fn(),
    stat: vi.fn(),
    fetchRawBlob: vi.fn(),
    writeFile: vi.fn(),
    writeBinaryFile: vi.fn(),
    mkdir: vi.fn(),
    moveFile: vi.fn(),
    removeFile: vi.fn(),
    bulkRemoveFiles: vi.fn(),
    downloadNode: vi.fn(),
  };
}

describe('drawer file client', () => {
  it('reads the published copy after a live failure and reports it', async () => {
    mocks.publishedListDir.mockReset();
    mocks.publishedReadFile.mockReset();
    const live = liveClient();
    let readLive = true;
    const failures: string[] = [];
    const client = createDrawerFileClient(live as unknown as FileClient, () => readLive, reason => {
      failures.push(reason ?? '');
      readLive = false;
    });

    live.listDir.mockRejectedValueOnce(Object.assign(new Error('workbench_provider_authentication'), { status: 500 }));
    mocks.publishedListDir.mockResolvedValue({
      nodes: [{ id: 'n1', name: 'README.md', path: 'README.md', type: 'markdown', size_bytes: 120 }],
      total: 1,
    });
    mocks.publishedReadFile.mockResolvedValue({ path: 'README.md', content: '# Hello' });

    const first = await client.listDir('proj-1', '');
    expect(first.nodes[0]?.name).toBe('README.md');
    expect(failures).toEqual(['workbench_provider_authentication']);

    const content = await client.readFile('proj-1', 'README.md');
    expect(content.content).toBe('# Hello');
    expect(live.readFile).not.toHaveBeenCalled();
  });

  it('writes go to the computer even while reads come from the published copy', async () => {
    mocks.publishedWriteFile.mockReset();
    const live = liveClient();
    live.writeFile.mockResolvedValue({ path: 'untitled.md', commit_id: '', merged: false, conflicts: [] });
    const client = createDrawerFileClient(live as unknown as FileClient, () => false, () => {});

    await client.writeFile('proj-1', 'untitled.md', '# Untitled\n');
    expect(live.writeFile).toHaveBeenCalledTimes(1);
    expect(mocks.publishedWriteFile).not.toHaveBeenCalled();
  });

  it('a failed write is reported, never redirected to the published copy', async () => {
    mocks.publishedWriteFile.mockReset();
    const live = liveClient();
    live.writeFile.mockRejectedValue(new Error('computer unavailable'));
    const client = createDrawerFileClient(live as unknown as FileClient, () => true, () => {});

    await expect(client.writeFile('proj-1', 'a.md', 'x')).rejects.toThrow('computer unavailable');
    expect(mocks.publishedWriteFile).not.toHaveBeenCalled();
  });

  it('rethrows AbortError without disabling live reads', async () => {
    const live = liveClient();
    let disabled = false;
    const client = createDrawerFileClient(live as unknown as FileClient, () => true, () => {
      disabled = true;
    });
    live.listDir.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }));

    await expect(client.listDir('proj-1', '')).rejects.toThrow('aborted');
    expect(disabled).toBe(false);
  });
});
