import { describe, expect, it, vi } from 'vitest';
import { createCloudWorkspaceFiles } from '@/features/cloud-files/workspaceFiles';
import type { CloudWorkspaceSession } from '@/features/cloud-files/workspaceSession';

vi.mock('@puppyone/shared-ui', () => ({ getFileSemanticKind: () => 'file' }));

describe('Cloud computer upload', () => {
  it('streams slices under one generation and validates each receipt', async () => {
    const size = 8 * 1024 * 1024 + 1;
    const file = {
      size,
      slice: (start: number, end: number) => ({ arrayBuffer: async () => new ArrayBuffer(end - start) }),
    } as File;
    const offsets: number[] = [];
    const ids = new Set<string>();
    const workspace = {
      ensure: async () => ({ generation: 'one' }),
      forgetOpening: vi.fn(),
      request: async (url: string, options: RequestInit) => {
        expect(url).toContain('generation=one');
        const body = JSON.parse(options.body as string);
        offsets.push(body.offset);
        ids.add(body.upload_id);
        expect(body.total_bytes).toBe(size);
        return { size: body.offset + atob(body.content_base64).length, revision: 'a'.repeat(64) };
      },
    } as unknown as CloudWorkspaceSession;
    const files = createCloudWorkspaceFiles(workspace, () => {});
    await files.uploadFile('x', file);
    expect(offsets).toEqual([0, 4194304, 8388608]);
    expect(ids.size).toBe(1);
    await expect(files.uploadFile('x', { size: 1000000001 } as File)).rejects.toThrow(/1 GB/);
  });
});
