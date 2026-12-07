import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveAgentEnv } from '../status.mjs';
import { buildCliRunArgs, resolveSafeCwd, runAgentTurn } from '../runs.mjs';

test('resolveSafeCwd blocks directory traversal outside /workspace/repo and runAgentTurn executes CLI', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-run-'));
  try {
    const repoDir = path.join(tmp, 'repo');
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(repoDir, { recursive: true });
    await mkdir(localBin, { recursive: true });

    assert.equal(resolveSafeCwd(null, repoDir), repoDir);
    assert.equal(resolveSafeCwd('sub', repoDir), path.join(repoDir, 'sub'));
    assert.throws(() => resolveSafeCwd('../../etc', repoDir), /escapes/);

    const claudeArgs = buildCliRunArgs('claude', {
      prompt: 'hi',
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'high',
    });
    assert.deepEqual(claudeArgs, [
      '-p', 'hi', '--output-format', 'stream-json', '--verbose',
      '--model', 'claude-sonnet-4-6', '--effort', 'high',
    ]);

    const fakeClaude = path.join(localBin, 'claude');
    await writeFile(
      fakeClaude,
      `#!${process.execPath}
console.log(JSON.stringify({ type: 'result', result: 'Hello from personal VM' }));
`,
    );
    await chmod(fakeClaude, 0o755);

    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    const result = await runAgentTurn(
      { run_id: 'run-1', agent_id: 'claude', prompt: 'say hi', repoRoot: repoDir },
      { env },
    );
    assert.equal(result.status, 'succeeded');
    assert.equal(result.text, 'Hello from personal VM');
    assert.equal(result.events.length, 1);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('runAgentTurn extracts codex exec --json item.completed agent_message text cleanly', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-codex-json-'));
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    const repoDir = path.join(tmp, 'repo');
    await mkdir(localBin, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    const fakeCodex = path.join(localBin, 'codex');
    await writeFile(
      fakeCodex,
      `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'Codex answer cleanly parsed' } }));
`,
    );
    await chmod(fakeCodex, 0o755);

    const env = resolveAgentEnv({ PATH: process.env.PATH }, tmp);
    const res = await runAgentTurn(
      { agent_id: 'codex', prompt: 'hi', repoRoot: repoDir },
      { env },
    );
    assert.equal(res.status, 'succeeded');
    assert.equal(res.text, 'Codex answer cleanly parsed');
    assert.equal(res.events.length, 2);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
