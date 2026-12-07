/** Real shared controller -> shared-file-user Git -> ordinary user, in an owned Linux image. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { readFile, rm, symlink, mkdtemp, stat, mkdir, chown } from 'node:fs/promises';
import { gitControl } from './workbench-git-layout.mjs';
import { gitHttpFixture } from './workbench-git-http-fixture.mjs';
import { CONTROL_ROOT, STATE } from './workbench-task.mjs';
const exec = promisify(execFile), ROOT = '/workspace/repo';
async function cleanRoot() {
  try { await exec('umount', [`${ROOT}/.git/HEAD`]); } catch {}
  try { await exec('chattr', ['-i', `${ROOT}/.git/HEAD`]); } catch {}
  await rm(ROOT, { recursive: true, force: true });
}
const enabled = process.env.PUPPYONE_WORKBENCH_ACCEPTANCE === '1' && process.platform === 'linux' && process.getuid() === 0;
function connection(workbench, generation, uid, remote) {
  const command = uid === null
    ? ['/opt/puppyone-agent/workbench-lifecycle.mjs', workbench, generation]
    : ['/opt/puppyone-agent/workbench-controller.mjs', String(uid), workbench, generation, randomUUID()];
  const child = spawn('node', command, { stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map(); let stderr = '';
  child.stderr.on('data', value => { stderr += value; });
  createInterface({ input: child.stdout }).on('line', value => {
    const frame = JSON.parse(value);
    if (frame.type === 'git_http' && remote) {
      remote.exchange(frame).then(result => child.stdin.write(JSON.stringify({type:'reply',id:frame.id,...result})+'\n'),
        error => child.stdin.write(JSON.stringify({type:'reply',id:frame.id,error:error.message})+'\n'));
    } else if (frame.type === 'control_result') {
      const request = waiting.get(frame.id); waiting.delete(frame.id);
      frame.error ? request?.reject(new Error(frame.error)) : request?.resolve(frame.result);
    }
  });
  child.on('exit', code => { for (const waiter of waiting.values()) waiter.reject(new Error(`Control exit ${code}: ${stderr}`)); });
  return { child, control: (action, value) => new Promise((resolve, reject) => {
    const id = randomUUID(); waiting.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ type: 'control', id, action, value })+'\n');
  }) };
}
async function user(uid, source) {
  return exec('node', ['--input-type=module', '-e', source], { uid, gid: 1000, cwd: ROOT,
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/node' }, timeout: 20000 });
}
async function fixture(fn, format = 'sha1', remote = null) {
  const identity = [randomUUID(), randomUUID()], clients = [];
  let exchanges = 0;
  const transport = remote && { ...remote, exchange: frame => { exchanges++; return remote.exchange(frame); } };
  try {
    const creation = connection(...identity, null, transport); clients.push(creation);
    const config = { project_id: 'fixture', object_format: format, target_ref: 'refs/heads/main', base_oid: remote?.base || null };
    await creation.control('initialize', config);
    const initializationRequests = exchanges;
    await creation.control('initialize', config); // Lost API ACK cannot cause another clone/reset.
    assert.equal(exchanges, initializationRequests);
    await assert.rejects(creation.control('initialize', { ...config, project_id: 'another-project' }), /intent mismatch/);
    creation.child.stdin.end(); await once(creation.child, 'exit'); clients.pop();
    for (const uid of [20000, 20001]) {
      const client = connection(...identity, uid, transport); clients.push(client);
      await client.control('prepare', { project_id: 'fixture', object_format: format, target_ref: 'refs/heads/main', base_oid: remote?.base || null });
    }
    assert.equal(exchanges, initializationRequests, 'Chat attachment performed Git network initialization');
    await fn(clients, { identity, config, transport });
  } finally {
    for (const { child } of clients) if (child.exitCode === null) { child.stdin.end(); await once(child, 'exit'); }
    await cleanRoot();
    await rm(CONTROL_ROOT, { recursive: true, force: true });
  }
}

for (const format of ['sha1', 'sha256']) {
test(`${format}: an empty local workspace does not publish a missing candidate`,
  { skip: !enabled, timeout: 30000 }, () => fixture(async (_, { identity, config }) => {
    const client = connection(...identity, 20002);
    try {
      await client.control('prepare', { ...config, base_oid: 'a'.repeat(format === 'sha256' ? 64 : 40) });
      const saved = await client.control('finalize', { message: 'No local changes' });
      assert.equal(saved.tip, null); assert.equal(saved.changed, false);
      assert.equal(saved.automatic_commit, false);
    } finally { client.child.stdin.end(); await once(client.child, 'exit'); }
  }, format));

test(`${format}: shared inspect/finalize preserves config and leaves ordinary Git usable`,
  { skip: !enabled, timeout: 30000 }, () => fixture(async clients => {
    await user(20000, `import {writeFile} from 'node:fs/promises';
      await writeFile('.git/config', '[core]\\nrepositoryformatversion=0\\nbare=false\\nhooksPath=/workspace/repo/hooks\\n[user]\\nname=Workspace User\\nemail=user@example.invalid\\n');
      await writeFile('note', 'shared');`);
    const before = await readFile(`${ROOT}/.git/config`, 'utf8');
    await clients[1].control('inspect');
    assert.equal(await readFile(`${ROOT}/.git/config`, 'utf8'), before);
    const saved = await clients[0].control('finalize', { message: 'Captured shared contents' });
    assert.ok(saved.tip);
    assert.equal(await readFile(`${ROOT}/.git/config`, 'utf8'), before);
    for (const uid of [20001, 1001]) {
      const result = await user(uid, `import {execFileSync} from 'node:child_process';
        console.log(execFileSync('git', ['-c','safe.directory=/workspace/repo','config','user.name'], {encoding:'utf8'}));
        execFileSync('git', ['-c','safe.directory=/workspace/repo','status','--porcelain']);`);
      assert.equal(result.stdout.trim(), 'Workspace User');
    }
  }, format));
}

for (const dirty of [false, true]) {
  test(`initialization ACK loss reconciles without overwriting files (dirty=${dirty})`,
    { skip: !enabled, timeout: 30000 }, async () => {
      const remote = await gitHttpFixture('sha1');
      try {
        await fixture(async (_, { identity, config, transport }) => {
          await rm(`${STATE}/binding.json`); // Crash after checkout, before the readiness marker.
          if (dirty) await user(1000, `await import('node:fs/promises').then(fs=>fs.writeFile('note','unique incomplete copy'));`);
          const retry = connection(...identity, null, transport);
          try {
            if (dirty) await assert.rejects(retry.control('initialize', config), /failed/);
            else assert.equal((await retry.control('initialize', config)).tip, remote.base);
            assert.equal(await readFile(`${ROOT}/note`, 'utf8'), dirty ? 'unique incomplete copy' : 'cloud starting point');
          } finally { retry.child.stdin.end(); await once(retry.child, 'exit'); }
        }, 'sha1', remote);
      } finally { await remote.close(); }
    });
}

test('first initialization never overwrites an ignored unique file',
  { skip: !enabled, timeout: 30000 }, async () => {
    const remote = await gitHttpFixture('sha1');
    const client = connection(randomUUID(), randomUUID(), null, remote);
    try {
      await mkdir(ROOT); await chown(ROOT, 1000, 1000);
      await exec('git', ['init', '--initial-branch=main', '.'], { cwd: ROOT, uid: 1000, gid: 1000 });
      await user(1000, `const fs=await import('node:fs/promises');
        await fs.writeFile('.git/info/exclude','note\\n'); await fs.writeFile('note','ignored unique file');`);
      await assert.rejects(client.control('initialize', { project_id: 'fixture', object_format: 'sha1',
        target_ref: 'refs/heads/main', base_oid: remote.base }), /failed/);
      assert.equal(await readFile(`${ROOT}/note`, 'utf8'), 'ignored unique file');
      await assert.rejects(readFile(`${STATE}/binding.json`), { code: 'ENOENT' });
    } finally {
      client.child.stdin.end(); await once(client.child, 'exit');
      await cleanRoot(); await rm(CONTROL_ROOT, { recursive: true, force: true });
      await remote.close();
    }
  });

test('lifecycle initialization cannot chown a user-planted root symlink',
  { skip: !enabled, timeout: 30000 }, async () => {
    const target = await mkdtemp('/run/workbench-protected-');
    const client = connection(randomUUID(), randomUUID(), null);
    try {
      await symlink(target, ROOT);
      await assert.rejects(client.control('initialize', { project_id: 'fixture', object_format: 'sha1',
        target_ref: 'refs/heads/main', base_oid: null }));
      assert.equal((await stat(target)).uid, 0);
    } finally {
      client.child.stdin.end(); await once(client.child, 'exit');
      await rm(ROOT, { force: true }); await rm(target, { recursive: true, force: true });
      await rm(CONTROL_ROOT, { recursive: true, force: true });
    }
  });

test('the file user cannot access control state or write its parent directory',
  { skip: !enabled, timeout: 30000 }, async () => fixture(async () => {
    await assert.rejects(user(1000, `await import('node:fs/promises').then(fs=>fs.readFile(${JSON.stringify(`${STATE}/binding.json`)}));`));
    await assert.rejects(user(1000, `await import('node:fs/promises').then(fs=>fs.access('/run', 2));`));
  }));

test('Chat cannot initialize an absent workspace', { skip: !enabled, timeout: 30000 }, async () => {
  const client = connection(randomUUID(), randomUUID(), 20000);
  try {
    await assert.rejects(client.control('prepare', { object_format: 'sha1', target_ref: 'refs/heads/main' }), /not initialized/);
    await assert.rejects(readFile(`${ROOT}/.git/HEAD`), { code: 'ENOENT' });
  } finally {
    if (client.child.exitCode === null) { client.child.stdin.end(); await once(client.child, 'exit'); }
    await rm(CONTROL_ROOT, { recursive: true, force: true });
  }
});

test('ordinary terminal Git remains readable throughout trusted inspections',
  { skip: !enabled, timeout: 30000 }, () => fixture(async clients => {
    const reader = user(1001, `import {execFileSync} from 'node:child_process';
      let failures=0;
      for(let i=0;i<150;i++) { try {execFileSync('git',['-c','safe.directory=/workspace/repo','status','--porcelain'], {stdio:'pipe'});}
        catch(error) {if(String(error.stderr).includes('Permission denied')) failures++; else throw error;} }
      console.log(failures);`);
    for (let i = 0; i < 20; i++) await clients[i % 2].control('inspect');
    assert.equal((await reader).stdout.trim(), '0', 'inspection temporarily made .git/config private');
  }));

test('concurrent hostile Git config cannot execute code or alter the root-owned control view',
  { skip: !enabled, timeout: 30000 }, () => fixture(async clients => {
    await user(20001, `import {writeFile,chmod} from 'node:fs/promises';
      await writeFile('attack.sh', '#!/bin/sh\\ntouch /workspace/repo/PWNED\\ncat\\n'); await chmod('attack.sh',0o755);
      await writeFile('.gitattributes','*.txt filter=attack\\n');
      await writeFile('note.txt','shared contents');`);
    const config = '[include]\\npath=/workspace/repo/.git/attack.conf\\n';
    const payload = '[filter "attack"]\\nclean=/workspace/repo/attack.sh\\nrequired=true\\n[core]\\nfsmonitor=/workspace/repo/attack.sh\\nhooksPath=/workspace/repo\\n';
    const attacker = user(20001, `import {writeFile,appendFile,rm} from 'node:fs/promises';
      import assert from 'node:assert/strict';
      const control=${JSON.stringify(gitControl('sha1') + '/config')};
      await assert.rejects(appendFile(control,'[include]\\npath=evil\\n'), {code:'EACCES'});
      await assert.rejects(rm(control), {code:'EACCES'});
      await writeFile('.git/attack.conf', ${JSON.stringify(payload)}.replaceAll('\\\\n','\\n'));
      for(let i=0;i<300;i++) { await writeFile('.git/config', ${JSON.stringify(config)}.replaceAll('\\\\n','\\n'));
        await new Promise(resolve=>setTimeout(resolve,2)); }`);
    for (let i=0;i<5;i++) await clients[0].control('finalize', {message:'No untrusted config execution'});
    await attacker;
    await assert.rejects(readFile(`${ROOT}/PWNED`), {code:'ENOENT'});
    assert.equal(await readFile(`${ROOT}/.git/config`,'utf8'), config.replaceAll('\\n','\n'));
  }));

for (const format of ['sha1', 'sha256']) {
  test(`${format}: an unmerged remote advance preserves the local commit and rejects only push`,
    { skip: !enabled, timeout: 30000 }, async () => {
      const remote = await gitHttpFixture(format);
      try {
        await fixture(async (_, { identity, config, transport }) => {
          const newer = await remote.advance('remote writer contents');
          const client = connection(...identity, 20002, transport);
          try {
            await client.control('prepare', { ...config, base_oid: newer });
            assert.equal(await readFile(`${ROOT}/note`, 'utf8'), 'cloud starting point');
            await user(20002, `await import('node:fs/promises').then(fs=>fs.writeFile('note','local task contents'));`);
            const saved = await client.control('finalize', { message: 'Unmerged local work' });
            assert.equal(saved.automatic_commit, true);
            assert.equal((await client.control('push', { candidate: saved.tip })).rejected, true);
            assert.equal((await client.control('inspect')).tip, saved.tip);
            assert.equal(await readFile(`${ROOT}/note`, 'utf8'), 'local task contents');
            assert.equal(await remote.command('rev-parse', 'main'), newer);
            assert.equal(await remote.command('show', 'main:note'), 'remote writer contents');
          } finally { client.child.stdin.end(); await once(client.child, 'exit'); }
        }, format, remote);
      } finally { await remote.close(); }
    });

  test(`${format}: actual shared control fetches, commits and retries the original candidate over stock Git HTTP`,
    { skip: !enabled, timeout: 30000 }, async () => {
      const remote = await gitHttpFixture(format);
      try {
        await fixture(async clients => {
          assert.equal(await readFile(`${ROOT}/note`, 'utf8'), 'cloud starting point');
          await user(20000, `await import('node:fs/promises').then(fs=>fs.writeFile('note','candidate A'));`);
          const first = await clients[0].control('finalize', {message:'Run A'});
          await user(20001, `await import('node:fs/promises').then(fs=>fs.writeFile('note','candidate B'));`);
          const second = await clients[1].control('finalize', {message:'Run B'});
          await user(1001, `await import('node:fs/promises').then(fs=>fs.writeFile('note','human unsaved'));`);
          await clients[0].control('push', {candidate:first.tip});
          await clients[0].control('push', {candidate:first.tip});
          assert.equal(await remote.command('rev-parse','main'), first.tip);
          assert.equal(await remote.command('show','main:note'), 'candidate A');
          // Run B descends from Run A, so it follows the branch Run A just moved.
          assert.equal((await clients[1].control('push', {candidate:second.tip, remote_tip:first.tip})).rejected, undefined);
          assert.equal(await remote.command('rev-parse','main'), second.tip);
          // Run A's work is now inside Run B's commit: nothing is left to publish.
          assert.equal((await clients[0].control('push', {candidate:first.tip, remote_tip:second.tip})).contained, true);
          assert.equal(await remote.command('rev-parse','main'), second.tip);
          assert.equal((await clients[1].control('inspect')).tip, second.tip);
          assert.equal(await readFile(`${ROOT}/note`, 'utf8'), 'human unsaved');
        }, format, remote);
      } finally { await remote.close(); }
    });
}

for (const format of ['sha1', 'sha256']) {
  test(`${format}: a Workspace saves, takes in the Project, resolves a conflict and publishes`,
    { skip: !enabled, timeout: 60000 }, async () => {
      const remote = await gitHttpFixture(format), identity = [randomUUID(), randomUUID()];
      const target = 'refs/heads/workspaces/owner', main = 'refs/heads/main';
      const config = { project_id: 'fixture', object_format: format, target_ref: target,
        source_ref: main, base_oid: remote.base };
      const lifecycle = connection(...identity, null, remote);
      const git = (action, value = {}) => lifecycle.control('workspace-git', { action, config, value });
      const write = (name, text) => user(1000, `await import('node:fs/promises').then(fs=>fs.writeFile(${JSON.stringify(name)},${JSON.stringify(text)}));`);
      const note = () => readFile(`${ROOT}/note`, 'utf8');
      const message = 'Bring in changes';
      try {
        await lifecycle.control('initialize', config);
        // 2: it can also save an external Agent's files without using its Git state.
        assert.equal((await lifecycle.control('capabilities')).workspace_git, 2);

        // Saving reaches only the Workspace's own branch.
        await write('local.md', 'local work');
        const saved = await git('save', { message: 'Save' });
        assert.equal(saved.status, 'saved');
        assert.notEqual(saved.tip, remote.base);
        assert.equal((await git('publish', { destination_ref: target })).status, 'pushed');
        assert.equal(await remote.command('rev-parse', target), saved.tip);
        assert.equal(await remote.command('rev-parse', main), remote.base);

        // The Project moved on: separate work merges without a person.
        const moved = await remote.advance('cloud change');
        const merged = await git('sync', { source_ref: main, message });
        assert.equal(merged.status, 'merged');
        assert.equal(await note(), 'cloud change');
        assert.equal(await readFile(`${ROOT}/local.md`, 'utf8'), 'local work');
        assert.equal((await exec('git', ['-c', `safe.directory=${ROOT}`, 'rev-parse', `${merged.tip}^2`], { cwd: ROOT })).stdout.trim(), moved);
        assert.equal((await git('sync', { source_ref: main, message })).status, 'up_to_date');

        // A real conflict stays in the files until a person resolves it.
        await write('note', 'human edit');
        await remote.advance('agent edit');
        const conflict = await git('sync', { source_ref: main, message });
        assert.equal(conflict.status, 'conflict');
        assert.deepEqual(conflict.paths, ['note']);
        assert.match(await note(), /^<{7} /m);
        const waiting = conflict.tip;
        assert.equal((await git('save', { message: 'Save' })).status, 'merging');
        assert.equal((await git('publish', { destination_ref: main })).status, 'merging');
        assert.equal((await git('sync', { source_ref: main, message })).status, 'conflict');
        const unresolved = await git('sync-finish', { message });
        assert.equal(unresolved.status, 'conflict');
        assert.deepEqual(unresolved.paths, ['note']);
        await write('note', 'resolved by a person');
        const finished = await git('sync-finish', { message });
        assert.equal(finished.status, 'merged');
        assert.equal(await note(), 'resolved by a person');

        // Only now can the work reach the Project's branch, as a fast-forward.
        assert.equal((await git('publish', { destination_ref: main })).status, 'pushed');
        assert.equal(await remote.command('rev-parse', main), finished.tip);
        assert.equal(await remote.command('show', `${main}:note`), 'resolved by a person');
        assert.notEqual(finished.tip, waiting);

        // Giving up returns to the saved work and lets the Workspace carry on.
        await write('note', 'second human edit');
        await remote.advance('second agent edit');
        const second = await git('sync', { source_ref: main, message });
        assert.equal(second.status, 'conflict');
        assert.equal((await git('sync-abort')).status, 'aborted');
        assert.equal(await note(), 'second human edit');
        assert.equal((await git('save', { message: 'Save' })).status, 'saved');
      } finally {
        if (lifecycle.child.exitCode === null) { lifecycle.child.stdin.end(); await once(lifecycle.child, 'exit'); }
        await cleanRoot();
        await rm(CONTROL_ROOT, { recursive: true, force: true });
        await remote.close();
      }
    });
}
