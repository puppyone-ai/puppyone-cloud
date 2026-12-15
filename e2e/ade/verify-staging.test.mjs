import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyStaging, stagingSpecs } from './verify-staging.mjs';

const passed = file => ({ location: { file }, expectedStatus: 'passed', results: [{ status: 'passed' }] });
const all = Object.entries(stagingSpecs).flatMap(([file, n]) => Array.from({length: n}, () => passed(file)));

test('full run needs all six including both live screen checks', () => {
  assert.deepEqual(verifyStaging(all, 'all'), stagingSpecs);
  for (const tests of [[], all.slice(1), all.filter((_, i) => i !== 4)]) {
    assert.throws(() => verifyStaging(tests, 'all'), /Missing staging evidence/);
  }
});

test('a skip, expected failure, empty result or retry cannot satisfy the gate', () => {
  for (const row of [{ results: [] }, { expectedStatus: 'failed' },
    { results: [{status: 'skipped'}] }, { results: [{status: 'failed'}, {status: 'passed'}] }]) {
    assert.throws(() => verifyStaging([{ ...passed('chat.spec.mjs'), ...row }], 'chat.spec.mjs'));
  }
  assert.throws(() => verifyStaging(all.map(t => ({ ...t, expectedStatus: 'skipped' })), 'all'));
});

test('targeted runs must prove the selected spec', () => {
  verifyStaging([passed('shell.spec.mjs')], 'shell.spec.mjs');
  assert.throws(() => verifyStaging([passed('shell.spec.mjs')], 'chat.spec.mjs'));
  assert.throws(() => verifyStaging([passed('screen.spec.mjs')], 'screen.spec.mjs'));
});
