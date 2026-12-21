import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runOperation } from './workbench-files-win.mjs';

test('Windows helper creates a complete file only and checks ordered receipts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-upload-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const size = 4 * 1024 * 1024;
  const first = Buffer.alloc(size, 17);
  const last = Buffer.from('end');
  const expected = Buffer.concat([first, last]);
  const operation = {
    path: 'video', upload_id: randomUUID(), total_bytes: expected.length, action: 'upload_chunk',
  };
  const send = (offset, data) => runOperation({ ...operation, offset, content_base64: data.toString('base64') }, dir);
  assert.equal((await send(size, last)).error, 'file_operation_rejected');
  assert.deepEqual(await send(0, first), { result: { size } });
  await assert.rejects(readFile(join(dir, 'video')), {code: 'ENOENT'});
  assert.deepEqual(await send(size, last), { result: {
    size: expected.length, revision: createHash('sha256').update(expected).digest('hex'),
  } });
  assert.deepEqual(await readFile(join(dir, 'video')), expected);
  assert.equal((await send(0, first)).error, 'file_conflict');
  operation.path = 'other';
  await send(0, first);
  await writeFile(join(dir, 'other'), 'concurrent');
  assert.equal((await send(size, last)).error, 'file_conflict');
  assert.equal(await readFile(join(dir, 'other'), 'utf8'), 'concurrent');
  assert.deepEqual((await readdir(dir)).sort(), ['other', 'video']);
});
