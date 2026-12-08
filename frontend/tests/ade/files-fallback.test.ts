import { describe, expect, it, vi } from 'vitest';
import { createResilientFileClient } from '@/features/ade/drawer/AdeFilesProvider';

const mocks = vi.hoisted(() => ({
  liveListDir: vi.fn(),
  publishedListDir: vi.fn(),
  liveReadFile: vi.fn(),
  publishedReadFile: vi.fn(),
}));

vi.mock('@/lib/workspaceFiles', () => ({
  createWorkspaceFiles: () => ({
    listDir: mocks.liveListDir,
    readFile: mocks.liveReadFile,
    stat: vi.fn(),
    fetchRawBlob: vi.fn(),
    writeFile: vi.fn(),
    mkdir: vi.fn(),
    moveFile: vi.fn(),
    removeFile: vi.fn(),
    bulkRemoveFiles: vi.fn(),
    downloadNode: vi.fn(),
  }),
  publishedFiles: {
    listDir: mocks.publishedListDir,
    readFile: mocks.publishedReadFile,
    stat: vi.fn(),
    fetchRawBlob: vi.fn(),
    writeFile: vi.fn(),
    mkdir: vi.fn(),
    moveFile: vi.fn(),
    removeFile: vi.fn(),
    bulkRemoveFiles: vi.fn(),
    downloadNode: vi.fn(),
  },
}));

describe('AdeFilesProvider resilient fallback', () => {
  it('falls back to Git publishedFiles on live sandbox 500 and caches live-unavailable', async () => {
    mocks.liveListDir.mockReset();
    mocks.publishedListDir.mockReset();
    mocks.liveReadFile.mockReset();
    mocks.publishedReadFile.mockReset();

    let liveDisabled = false;
    const client = createResilientFileClient(
      { id: 'wb-1', generation: 'g1', target_ref: 'workspace', project_id: 'proj-1', state: 'running' },
      () => liveDisabled,
      () => {
        liveDisabled = true;
      },
    );

    mocks.liveListDir.mockRejectedValueOnce(
      Object.assign(new Error('workbench_provider_authentication'), { status: 500 }),
    );
    mocks.publishedListDir.mockResolvedValue({
      nodes: [{ id: 'n1', name: 'README.md', path: 'README.md', type: 'markdown', size_bytes: 120 }],
      total: 1,
    });
    mocks.publishedReadFile.mockResolvedValue({
      path: 'README.md',
      content: '# Hello',
      is_binary: false,
      size: 7,
      mime_type: 'text/markdown',
    });

    const first = await client.listDir('proj-1', '');
    expect(first.nodes).toHaveLength(1);
    expect(first.nodes[0]?.name).toBe('README.md');
    expect(liveDisabled).toBe(true);
    expect(mocks.liveListDir).toHaveBeenCalledTimes(1);
    expect(mocks.publishedListDir).toHaveBeenCalledTimes(1);

    // Subsequent calls bypass failed live endpoint immediately
    const content = await client.readFile('proj-1', 'README.md');
    expect(content.content).toBe('# Hello');
    expect(mocks.liveReadFile).not.toHaveBeenCalled();
    expect(mocks.publishedReadFile).toHaveBeenCalledTimes(1);
  });

  it('rethrows AbortError without permanently disabling live workspace reads', async () => {
    mocks.liveListDir.mockReset();
    let liveDisabled = false;
    const client = createResilientFileClient(
      { id: 'wb-2', generation: 'g2', target_ref: 'workspace', project_id: 'proj-1', state: 'running' },
      () => liveDisabled,
      () => {
        liveDisabled = true;
      },
    );

    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    mocks.liveListDir.mockRejectedValueOnce(abortErr);

    await expect(client.listDir('proj-1', '')).rejects.toThrow('aborted');
    expect(liveDisabled).toBe(false);
  });
});
