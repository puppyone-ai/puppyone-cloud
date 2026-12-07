import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_CATALOG,
  agentReceiptPath,
  discoverAgents,
  loadAgentCatalog,
  readInstalledReceipt,
  resolveAgentEnv,
} from '../status.mjs';
import { computeSha512Integrity, installAgent } from '../install.mjs';

test('installAgent installs only the requested pinned CLI into ~/.local after sha512 verification, writes receipt, clears npm cache, and prunes duplicate opencode baseline', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-install-'));
  try {
    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    const fakeTarball = Buffer.from('fake-opencode-tarball-bytes-v1.19.6');
    const customCatalog = {
      ...AGENT_CATALOG,
      opencode: {
        ...AGENT_CATALOG.opencode,
        integrity: computeSha512Integrity(fakeTarball),
      },
    };
    const npmCalls = [];
    const fakeExec = async (cmd, args) => {
      if (cmd === 'npm') {
        npmCalls.push(args);
        if (args[0] === 'pack') {
          const stageDir = args[args.indexOf('--pack-destination') + 1];
          const tgzName = `opencode-ai-${customCatalog.opencode.version}.tgz`;
          await writeFile(path.join(stageDir, tgzName), fakeTarball);
          return { stdout: `${tgzName}\n`, stderr: '' };
        }
        const prefix = args[args.indexOf('--prefix') + 1];
        const binPath = path.join(prefix, 'bin', 'opencode');
        await mkdir(path.dirname(binPath), { recursive: true });
        await writeFile(
          binPath,
          '#!/bin/sh\nif [ "$1" = "auth" ] && [ "$2" = "list" ]; then echo "0 credentials"; exit 0; fi\necho "opencode 1.19.6"\n',
        );
        await chmod(binPath, 0o755);
        const mods = path.join(prefix, 'lib', 'node_modules', 'opencode-ai', 'node_modules');
        await mkdir(path.join(mods, 'opencode-linux-x64'), { recursive: true });
        await mkdir(path.join(mods, 'opencode-linux-x64-baseline'), { recursive: true });
        await mkdir(env.npm_config_cache, { recursive: true });
        await writeFile(path.join(env.npm_config_cache, 'tarball.tgz'), 'cached');
        return { stdout: 'added 3 packages', stderr: '' };
      }
      if (args[0] === 'auth' && args[1] === 'list') {
        return { stdout: '0 credentials\n', stderr: '' };
      }
      return { stdout: `opencode ${customCatalog.opencode.version}\n`, stderr: '' };
    };

    const result = await installAgent('opencode', {
      env,
      execImpl: fakeExec,
      catalog: customCatalog,
    });
    assert.equal(npmCalls.length, 2);
    assert.equal(npmCalls[0][0], 'pack');
    assert.equal(npmCalls[0][1], `opencode-ai@${customCatalog.opencode.version}`);
    assert.equal(npmCalls[1][0], 'install');
    assert.equal(npmCalls[1][1], '--global');
    assert.equal(npmCalls[1][npmCalls[1].indexOf('--prefix') + 1], path.join(tmp, '.local'));
    assert.ok(npmCalls[1].at(-1).endsWith('.tgz'));

    assert.equal(result.id, 'opencode');
    assert.equal(result.installed, true);
    assert.equal(result.installed_version, customCatalog.opencode.version);
    assert.equal(result.wanted_version, customCatalog.opencode.version);
    assert.equal(result.needs_update, false);

    const receipt = await readInstalledReceipt(tmp, 'opencode');
    assert.equal(receipt.version, customCatalog.opencode.version);
    assert.equal(receipt.package, 'opencode-ai');

    const mods = path.join(tmp, '.local', 'lib', 'node_modules', 'opencode-ai', 'node_modules');
    await assert.doesNotReject(() => stat(path.join(mods, 'opencode-linux-x64')));
    await assert.rejects(() => stat(path.join(mods, 'opencode-linux-x64-baseline')));
    await assert.rejects(() => stat(env.npm_config_cache));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T6: installAgent rejects integrity mismatch and leaves no CLI binary or receipt behind', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-t6-integrity-mismatch-'));
  try {
    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    let installCalled = false;
    const fakeExec = async (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'pack') {
        const stageDir = args[args.indexOf('--pack-destination') + 1];
        await writeFile(path.join(stageDir, 'tampered.tgz'), Buffer.from('tampered-tarball-content'));
        return { stdout: 'tampered.tgz\n', stderr: '' };
      }
      if (cmd === 'npm' && args[0] === 'install') {
        installCalled = true;
      }
      return { stdout: '', stderr: '' };
    };

    await assert.rejects(
      installAgent('codex', { env, execImpl: fakeExec }),
      /Integrity mismatch for @openai\/codex@/,
    );
    assert.equal(installCalled, false);
    await assert.rejects(() => stat(path.join(tmp, '.local', 'bin', 'codex')));
    await assert.rejects(() => stat(agentReceiptPath(tmp, 'codex')));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T7: version mismatch reports needs_update and reinstall upgrades CLI without touching credential file content or mtime', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-t7-upgrade-preserves-key-'));
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    const codexDir = path.join(tmp, '.codex');
    const receiptDir = path.dirname(agentReceiptPath(tmp, 'codex'));
    await mkdir(localBin, { recursive: true });
    await mkdir(codexDir, { recursive: true });
    await mkdir(receiptDir, { recursive: true });

    const authFile = path.join(codexDir, 'auth.json');
    const authPayload = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'keep-me-untouched-t7' },
    });
    await writeFile(authFile, authPayload);
    const fixedTime = new Date('2026-01-15T12:00:00.000Z');
    await utimes(authFile, fixedTime, fixedTime);
    const beforeStat = await stat(authFile);

    const fakeCodex = path.join(localBin, 'codex');
    await writeFile(
      fakeCodex,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.170.0"; exit 0; fi
if [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "Logged in using ChatGPT"; exit 0; fi
exit 0
`,
    );
    await chmod(fakeCodex, 0o755);
    await writeFile(
      agentReceiptPath(tmp, 'codex'),
      JSON.stringify({ id: 'codex', package: '@openai/codex', version: '0.170.0' }),
    );

    const newTarball = Buffer.from('verified-codex-tarball-0.174.0');
    const upgradeCatalog = {
      ...AGENT_CATALOG,
      codex: {
        ...AGENT_CATALOG.codex,
        version: '0.174.0',
        integrity: computeSha512Integrity(newTarball),
      },
    };
    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);

    const before = await discoverAgents({ env, catalog: upgradeCatalog });
    const codexBefore = before.agents.find((a) => a.id === 'codex');
    assert.equal(codexBefore.installed, true);
    assert.equal(codexBefore.auth_state, 'logged_in');
    assert.equal(codexBefore.installed_version, '0.170.0');
    assert.equal(codexBefore.wanted_version, '0.174.0');
    assert.equal(codexBefore.needs_update, true);

    const fakeExec = async (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'pack') {
        const stageDir = args[args.indexOf('--pack-destination') + 1];
        await writeFile(path.join(stageDir, 'openai-codex-0.174.0.tgz'), newTarball);
        return { stdout: 'openai-codex-0.174.0.tgz\n', stderr: '' };
      }
      if (cmd === 'npm' && args[0] === 'install') {
        await writeFile(
          fakeCodex,
          `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
if [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "Logged in using ChatGPT"; exit 0; fi
exit 0
`,
        );
        await chmod(fakeCodex, 0o755);
        return { stdout: 'added 2 packages', stderr: '' };
      }
      if (args[0] === '--version') return { stdout: 'codex-cli 0.174.0\n', stderr: '' };
      if (args[0] === 'login' && args[1] === 'status') {
        return { stdout: 'Logged in using ChatGPT\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const after = await installAgent('codex', { env, execImpl: fakeExec, catalog: upgradeCatalog });
    assert.equal(after.installed_version, '0.174.0');
    assert.equal(after.wanted_version, '0.174.0');
    assert.equal(after.needs_update, false);
    assert.equal(after.auth_state, 'logged_in');
    assert.ok(!JSON.stringify(after).includes('keep-me-untouched-t7'));

    const afterStat = await stat(authFile);
    const afterContent = await readFile(authFile, 'utf8');
    assert.equal(afterContent, authPayload);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T8: catalog.json pins exact versions with sha512 integrity and install commands always include @version', async () => {
  const catalog = loadAgentCatalog();
  for (const id of ['claude', 'codex', 'opencode', 'pi']) {
    const spec = catalog[id];
    assert.ok(spec, `missing catalog entry for ${id}`);
    assert.match(spec.version, /^\d+\.\d+\.\d+/);
    assert.match(spec.integrity, /^sha512-[A-Za-z0-9+/]+=*$/);
    assert.ok(spec.package.length > 0);
    assert.ok(spec.binary.length > 0);
    assert.ok(Array.isArray(spec.authMethods) && spec.authMethods.length > 0);
    assert.ok(Array.isArray(spec.statusCommand) && spec.statusCommand.length > 0);
    assert.ok(Array.isArray(spec.loginArgs) && spec.loginArgs.length > 0);
    assert.ok(Array.isArray(spec.logoutArgs) && spec.logoutArgs.length > 0);

    const tmp = await mkdtemp(path.join(os.tmpdir(), `po-t8-${id}-`));
    try {
      const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
      const tarball = Buffer.from(`pkg-${id}-${spec.version}`);
      const patched = {
        ...catalog,
        [id]: { ...spec, integrity: computeSha512Integrity(tarball) },
      };
      const packArgs = [];
      await installAgent(id, {
        env,
        catalog: patched,
        execImpl: async (cmd, args) => {
          if (cmd === 'npm' && args[0] === 'pack') {
            packArgs.push(args[1]);
            const stageDir = args[args.indexOf('--pack-destination') + 1];
            const tgz = `${id}-${spec.version}.tgz`;
            await writeFile(path.join(stageDir, tgz), tarball);
            return { stdout: `${tgz}\n`, stderr: '' };
          }
          if (cmd === 'npm' && args[0] === 'install') {
            const prefix = args[args.indexOf('--prefix') + 1];
            const bin = path.join(prefix, 'bin', spec.binary);
            await mkdir(path.dirname(bin), { recursive: true });
            await writeFile(bin, '#!/bin/sh\necho "0.0.0"\n');
            await chmod(bin, 0o755);
            return { stdout: '', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      });
      assert.deepEqual(packArgs, [`${spec.package}@${spec.version}`]);
      assert.notEqual(packArgs[0], spec.package);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  const dockerfile = await readFile(new URL('../../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /COPY agent-compute\/ \/opt\/puppyone-agent\/agent-compute\//);
  assert.doesNotMatch(dockerfile, /npm install.*(?:claude-code|@openai\/codex|opencode-ai|pi-coding-agent)/);
});
