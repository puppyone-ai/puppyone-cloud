/** Cross-platform unit tests for platform adapter, git-gate.mjs, and workbench-files-win.mjs. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { evaluateGitGate, runGitGate } from '../git-gate.mjs';
import { executeWorkspaceFileOp, runOperation, splitParts } from '../workbench-files-win.mjs';
import { posix, windows } from './index.mjs';

test('posix and windows platform adapters declare expected layouts matching sandbox/platforms', () => {
  assert.equal(posix.nodeBin, 'node');
  assert.equal(posix.agentRoot, '/opt/puppyone-agent');
  assert.equal(posix.repoRoot, '/workspace/repo');
  assert.equal(posix.filesIpcEndpoint, '/run/puppyone-workbench/files.sock');
  assert.equal(posix.isNamedPipe(posix.filesIpcEndpoint), false);

  assert.equal(windows.nodeBin, 'node.exe');
  assert.equal(windows.agentRoot, 'C:\\ProgramData\\PuppyOne\\agent');
  assert.equal(windows.repoRoot, 'C:\\workspace\\repo');
  assert.equal(windows.filesIpcEndpoint, '\\\\.\\pipe\\puppyone-workbench-files');
  assert.equal(windows.isNamedPipe(windows.filesIpcEndpoint), true);
  assert.equal(windows.isNamedPipe('C:\\tmp\\a.sock'), false);
  assert.ok(windows.gitSafetyArgs('C:\\workspace\\repo').includes('core.autocrlf=false'));
  assert.ok(windows.gitSafetyArgs('C:\\workspace\\repo').includes('core.longpaths=true'));
  assert.ok(windows.gitSafetyArgs('C:\\workspace\\repo').includes('core.filemode=false'));
  assert.equal(windows.desktopEnvFlags('\\\\.\\pipe\\puppyone-cua-driver').DISPLAY, undefined);
  assert.equal(posix.desktopEnvFlags('/run/puppyone-desktop/cua-driver.sock').DISPLAY, ':1');
});

test('git-gate.mjs enforces one-branch rules cross-platform', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'puppyone-git-gate-mjs-'));
  const repo = path.join(dir, 'repo');
  const outside = path.join(dir, 'outside');
  await mkdir(repo);
  await mkdir(outside);
  t.after(() => rm(dir, { recursive: true, force: true }));

  const realGit = process.platform === 'win32' ? windows.resolveRealGit() : posix.resolveRealGit();
  const git = (cwd, args) =>
    execFileSync(realGit, ['-c', 'core.autocrlf=false', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

  for (const r of [repo, outside]) {
    git(r, ['init', '-b', 'main']);
    git(r, ['config', 'user.name', 'Test']);
    git(r, ['config', 'user.email', 'test@example.invalid']);
    await writeFile(path.join(r, 'note.txt'), 'hello\n');
    git(r, ['add', '.']);
    git(r, ['commit', '-m', 'seed']);
    git(r, ['branch', 'other']);
  }

  // Blocked inside workspace
  for (const args of [
    ['-c', 'alias.go=switch other', 'go'],
    ['switch', 'other'],
    ['checkout', 'other'],
    ['checkout', '-b', 'feat'],
    ['rebase', 'other'],
    ['bisect', 'start'],
    ['update-ref', 'HEAD', 'other'],
    ['symbolic-ref', 'HEAD', 'refs/heads/other'],
    ['worktree', 'add', '../wt', 'other'],
    ['stash', 'branch', 'other'],
    ['branch', '-m', 'renamed'],
  ]) {
    const res = evaluateGitGate(args, { realGit, root: repo, cwd: repo });
    assert.equal(res.allowed, false, `Expected blocked for: git ${args.join(' ')}`);
  }

  // Allowed inside workspace
  for (const args of [
    ['status'],
    ['symbolic-ref', 'HEAD'],
    ['checkout', '--', 'note.txt'],
    ['checkout', 'HEAD', 'note.txt'],
    ['branch', '--list'],
  ]) {
    const res = evaluateGitGate(args, { realGit, root: repo, cwd: repo });
    assert.equal(res.allowed, true, `Expected allowed for: git ${args.join(' ')}`);
  }

  // Repo alias expansion blocked inside workspace
  git(repo, ['config', 'alias.hop', 'switch other']);
  assert.equal(evaluateGitGate(['hop'], { realGit, root: repo, cwd: repo }).allowed, false);

  // Outside workspace allowed (except -c alias.*)
  assert.equal(evaluateGitGate(['switch', 'other'], { realGit, root: repo, cwd: outside }).allowed, true);
  assert.equal(runGitGate(['status', '--short'], { realGit, root: repo, cwd: repo }), 0);
});

test('workbench-files-win.mjs implements full confined file protocol', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'puppyone-files-win-'));
  const repo = path.join(dir, 'repo');
  const secretOutside = path.join(dir, 'outside-secret.txt');
  await mkdir(repo);
  await writeFile(secretOutside, 'TOP_SECRET');
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Path validation rejects traversal, .git, backslashes, Windows reserved names
  for (const bad of ['..', 'a/../b', '.git', '.git/HEAD', 'a\\b', 'CON', 'nul.txt', 'a ', 'a.']) {
    assert.throws(() => splitParts(bad), /Invalid workspace path/);
  }

  // Create file (no-clobber)
  const payload = Buffer.from('hello world\n'.repeat(100), 'utf8');
  const createRes = await runOperation(
    {
      action: 'write',
      path: 'hello.txt',
      content_base64: deflateSync(payload).toString('base64'),
      content_encoding: 'deflate',
      expected_revision: null,
    },
    repo,
  );
  assert.ok(createRes.result.revision);
  assert.equal(createRes.result.size, payload.length);

  // Duplicate create must conflict
  const dupRes = await runOperation(
    {
      action: 'write',
      path: 'hello.txt',
      content_base64: Buffer.from('dup').toString('base64'),
      expected_revision: null,
    },
    repo,
  );
  assert.equal(dupRes.error, 'file_conflict');

  // Read with deflate transfer encoding
  const readRes = await runOperation(
    { action: 'read', path: 'hello.txt', transfer_encoding: 'deflate' },
    repo,
  );
  assert.equal(readRes.result.content_encoding, 'deflate');
  assert.deepEqual(inflateSync(Buffer.from(readRes.result.content_base64, 'base64')), payload);

  // Optimistic update with matching revision
  const updated = Buffer.from('updated content\n', 'utf8');
  const editRes = await runOperation(
    {
      action: 'write',
      path: 'hello.txt',
      content_base64: updated.toString('base64'),
      expected_revision: createRes.result.revision,
    },
    repo,
  );
  assert.equal(editRes.result.size, updated.length);
  assert.equal(await readFile(path.join(repo, 'hello.txt'), 'utf8'), 'updated content\n');

  // mkdir, move, no-clobber move conflict, list, remove
  assert.deepEqual((await runOperation({ action: 'mkdir', path: 'sub' }, repo)).result, {});
  assert.deepEqual(
    (await runOperation({ action: 'move', path: 'hello.txt', destination: 'sub/moved.txt' }, repo)).result,
    {},
  );
  await writeFile(path.join(repo, 'other.txt'), 'x');
  assert.equal(
    (await runOperation({ action: 'move', path: 'other.txt', destination: 'sub/moved.txt' }, repo)).error,
    'file_conflict',
  );
  const listed = await executeWorkspaceFileOp(repo, { action: 'list', path: '' });
  assert.deepEqual(
    listed.entries.map((e) => [e.name, e.kind]),
    [
      ['sub', 'directory'],
      ['other.txt', 'file'],
    ],
  );

  // Symlink escape refusal (when OS permits symlink creation without admin)
  let symlinkCreated = false;
  try {
    await symlink(secretOutside, path.join(repo, 'escape.txt'));
    symlinkCreated = true;
  } catch {}
  if (symlinkCreated) {
    const escRead = await runOperation({ action: 'read', path: 'escape.txt' }, repo);
    assert.equal(escRead.error, 'file_operation_rejected');
  }

  // Recursive remove
  assert.deepEqual((await runOperation({ action: 'remove', path: 'sub' }, repo)).result, {});
  assert.equal((await runOperation({ action: 'read', path: 'sub/moved.txt' }, repo)).error, 'file_not_found');
});

test('the Windows screen streamer is started in the signed-in desktop session', async () => {
  const source = await readFile(new URL('./windows.mjs', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('export async function spawnScreenStreamer'));
  assert.match(body.slice(0, body.indexOf('\n}\n')), /desktopSession: true/);
  const relay = await readFile(new URL('../screen/signal-relay.mjs', import.meta.url), 'utf8');
  assert.match(relay, /isWindows\s*\?\s*await windows\.spawnScreenStreamer/);
});
