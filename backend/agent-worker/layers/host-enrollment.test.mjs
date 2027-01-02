// A new cloud computer's Host enrolls with the one-time code the Cloud hands
// the machine (ADR-025 decision A). `run.mjs host-enrollment` (as root)
// writes it where the Host looks: the Cloud's API base and the code, each a
// private file of the Agent user in the Host's data directory.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeHostEnrollment } from './run.mjs';

const CODE = 'Zk3qJ8tW1nR5yB0cV7xM2pL9sD4fG6hK-aE_uI0oP3w';
const mode = async path => (await stat(path)).mode & 0o777;

test('the code and the Cloud land as private files of the Agent user', async () => {
  const root = await mkdtemp(join(tmpdir(), 'host-enrollment-'));
  try {
    const dataDir = join(root, 'puppyone-host');
    const owned = [];
    await writeHostEnrollment(
      { deployment: 'https://api.puppyone.ai/api/v1', code: CODE },
      { dataDir, chown: async path => owned.push(path) },
    );
    assert.equal(await readFile(join(dataDir, 'enroll-code'), 'utf8'), CODE);
    assert.equal(await readFile(join(dataDir, 'deployment'), 'utf8'), 'https://api.puppyone.ai/api/v1');
    assert.equal(await mode(dataDir), 0o700);
    assert.equal(await mode(join(dataDir, 'enroll-code')), 0o600);
    assert.equal(await mode(join(dataDir, 'deployment')), 0o600);
    // The directory and each file (written beside it, then moved in) belong to the Agent user.
    assert.equal(owned[0], dataDir);
    assert.deepEqual(owned.slice(1).map(path => path.split('.tmp.')[0]), [join(dataDir, 'deployment'), join(dataDir, 'enroll-code')]);

    // A newer code replaces the old one.
    await writeFile(join(dataDir, 'enroll-code'), 'old');
    await writeHostEnrollment({ deployment: 'https://api.puppyone.ai/api/v1', code: CODE.replace('Z', 'Y') },
      { dataDir, chown: async () => {} });
    assert.equal(await readFile(join(dataDir, 'enroll-code'), 'utf8'), CODE.replace('Z', 'Y'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('only an https Cloud (or one on this computer) and a well-formed code are written', async () => {
  const root = await mkdtemp(join(tmpdir(), 'host-enrollment-'));
  try {
    const dataDir = join(root, 'puppyone-host');
    const write = payload => writeHostEnrollment(payload, { dataDir, chown: async () => {} });
    for (const deployment of ['https://name:password@example.test','https://example.test/?secret=1','https://example.test/#fragment']) {
      await assert.rejects(write({deployment, code: CODE}), /Invalid host enrollment/);
    }
    await assert.rejects(write({ deployment: 'http://api.puppyone.ai/api/v1', code: CODE }));
    await assert.rejects(write({ deployment: 'https://api.puppyone.ai/api/v1\nx', code: CODE }));
    await assert.rejects(write({ deployment: 'https://api.puppyone.ai/api/v1', code: 'short' }));
    await assert.rejects(write({ deployment: 'https://api.puppyone.ai/api/v1', code: `${CODE}\n` }));
    await assert.rejects(write({ deployment: 'https://api.puppyone.ai/api/v1', code: CODE, extra: 1 }));
    await write({ deployment: 'http://localhost:8000/api/v1', code: CODE });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
