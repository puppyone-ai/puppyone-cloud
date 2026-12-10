// @vitest-environment node
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('vendored Desktop UI', () => {
  it('matches PROVENANCE.json: no file edited, removed or added by hand', () => {
    const script = path.resolve(__dirname, '../../packages/desktop-ui/scripts/sync-from-desktop.mjs');
    let output = '';
    try {
      output = execFileSync(process.execPath, [script, '--check'], { encoding: 'utf8', stdio: 'pipe' });
    } catch (error) {
      const failed = error as { stdout?: string; stderr?: string };
      throw new Error(`${failed.stdout ?? ''}${failed.stderr ?? ''}`);
    }
    expect(output).toMatch(/vendored files match/);
  });
});
