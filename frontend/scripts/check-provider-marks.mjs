// Independent of Cargo and of any checkout outside the Web build context.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = path => readFileSync(join(root, path));
const files = JSON.parse(read('generated/provider-files.json'));
const { keys, marks } = JSON.parse(read('generated/provider-marks.json'));
const expected = ['generated/provider-marks.json'];
for (const dir of ['public/icons/agents', 'public/assets/icons/agents']) {
  for (const file of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
    if (file.isFile() && file.name !== '.DS_Store') expected.push(relative(root, join(file.parentPath, file.name)).split(sep).join('/'));
  }
}
assert.deepEqual(Object.keys(files).sort(), expected.sort(), 'Provider file list changed');
for (const path of expected) {
  const digest = createHash('sha256').update(read(path)).digest('hex');
  assert.equal(digest, files[path], 'Stale generated provider file: ' + path);
}
for (const id of Object.values(keys)) assert.ok(Object.hasOwn(marks, id), 'Missing provider ' + id);
for (const [id, mark] of Object.entries(marks)) {
  assert.equal(keys[id], id);
  for (const role of ['navigation', 'launcher', 'brand']) {
    for (const mode of ['light', 'dark']) {
      assert.ok(files['public' + mark[role][mode]], [id, role, mode].join(' '));
    }
  }
}
console.log('Verified standalone Web artwork for ' + Object.keys(marks).length + ' brands');
