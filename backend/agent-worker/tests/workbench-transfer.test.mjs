import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeWorkspaceFileOp } from '../workbench-files-win.mjs';

test('guarded workbench removal never recurses or unlinks edited bytes', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'transfer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const execute = request => executeWorkspaceFileOp(root, request);
  await mkdir(path.join(root, 'folder'));
  const file = path.join(root, 'folder', 'a');
  await writeFile(file, 'edited');
  const list = await execute({ action: 'list', path: 'folder' });
  assert.ok(list.remove_if_revision && list.remove_empty_dir && !list.incomplete);
  const empty = { action: 'remove_empty_dir', path: 'folder' };
  const expected = createHash('sha256').update('original').digest('hex');
  const remove = { action: 'remove_if_revision', path: 'folder/a', expected_revision: expected };
  await assert.rejects(execute(empty));
  await assert.rejects(execute(remove), { code: 'CONFLICT' });
  assert.equal(await readFile(file, 'utf8'), 'edited');
  await writeFile(file, 'original');
  assert.deepEqual(await execute(remove), { removed_revision: expected });
  assert.deepEqual(await execute(empty), { removed_empty_dir: true });
  assert.deepEqual(await readdir(root), []);
});
