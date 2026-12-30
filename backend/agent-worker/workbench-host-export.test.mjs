import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NFS_PORT,
  TUNNEL_SSH_PORT,
  formatKnownHostsLine,
  isSpritesInternalHost,
  parseMountTable,
  removeAuthorizedKey,
  renderAuthorizedKeyLine,
  renderGaneshaConfig,
  renderSshdConfig,
  upsertAuthorizedKeys,
  validateAgentId,
  validateEd25519PublicKey,
  validateProtocol,
  validateTransport,
} from './workbench-host-export.mjs';

const VALID_KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOV/sharedagentkeyAsharedagentkeyAshareda';
const VALID_KEY_B = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOV/sharedagentkeyBsharedagentkeyBsharedb';
const HOST_IP = 'workspace--pw-host.sprite.internal';

test('validators reject malformed keys, agent ids, and protocols', () => {
  assert.equal(validateEd25519PublicKey(`${VALID_KEY_A} comment@host`), VALID_KEY_A);
  assert.equal(validateEd25519PublicKey(`${VALID_KEY_A} puppyone-host-export\n`), VALID_KEY_A);
  assert.equal(validateEd25519PublicKey(`  ${VALID_KEY_A}\r\n`), VALID_KEY_A);
  assert.throws(() => validateEd25519PublicKey('ssh-rsa AAAA'), /Invalid Ed25519/);
  assert.throws(() => validateEd25519PublicKey(`${VALID_KEY_A}\ncommand="id"`), /Invalid Ed25519/);
  assert.equal(validateAgentId('agent_01-abc'), 'agent_01-abc');
  assert.throws(() => validateAgentId('../escape'), /Invalid agent_id/);
  assert.equal(validateProtocol('nfs_ganesha'), 'nfs_ganesha');
  assert.equal(validateProtocol('sshfs'), 'sshfs');
  assert.throws(() => validateProtocol('smb'), /Unsupported export protocol/);
});

test('ganesha config binds strictly to 127.0.0.1 and squashes to UID/GID 1000', () => {
  const cfg = renderGaneshaConfig();
  assert.match(cfg, /Bind_addr = 127\.0\.0\.1;/);
  assert.match(cfg, new RegExp(`NFS_Port = ${NFS_PORT};`));
  assert.match(cfg, /NFS_Protocols = 4;/);
  assert.match(cfg, /Path = "\/workspace\/repo";/);
  assert.match(cfg, /Squash = All_Squash;/);
  assert.match(cfg, /Anonymous_uid = 1000;/);
  assert.match(cfg, /Anonymous_gid = 1000;/);
});

test('sshd config binds to the internal service and enforces protocol-scoped confinement', () => {
  const nfsCfg = renderSshdConfig({
    protocol: 'nfs_ganesha',
    hostIp: HOST_IP,
    port: TUNNEL_SSH_PORT,
    hostKeyPath: '/run/puppyone-workbench/export/keys/ssh_host_ed25519_key',
    authorizedKeysPath: '/run/puppyone-workbench/export/authorized_keys_nfs_ganesha',
    pidFile: '/run/puppyone-workbench/export/sshd_nfs_ganesha.pid',
  });
  assert.match(nfsCfg, /ListenAddress 0\.0\.0\.0/);
  assert.match(nfsCfg, /AllowUsers puppyone-export/);
  assert.match(nfsCfg, /Match User puppyone-export/);
  assert.match(nfsCfg, /AllowTcpForwarding local/);
  assert.match(nfsCfg, /PermitOpen 127\.0\.0\.1:2049/);
  assert.match(nfsCfg, /ForceCommand \/bin\/false/);
  assert.match(nfsCfg, /PasswordAuthentication no/);

  const sftpCfg = renderSshdConfig({
    protocol: 'sshfs',
    hostIp: HOST_IP,
    port: 2222,
    hostKeyPath: '/run/puppyone-workbench/export/keys/ssh_host_ed25519_key',
    authorizedKeysPath: '/run/puppyone-workbench/export/authorized_keys_sshfs',
    pidFile: '/run/puppyone-workbench/export/sshd_sshfs.pid',
  });
  assert.match(sftpCfg, /AllowUsers node/);
  assert.match(sftpCfg, /Match User node/);
  assert.match(sftpCfg, /ForceCommand internal-sftp -d \/workspace\/repo/);
  assert.match(sftpCfg, /AllowTcpForwarding no/);

  assert.throws(
    () => renderSshdConfig({ protocol: 'nfs_ganesha', transport: 'public', port: 2223, hostKeyPath: 'k', authorizedKeysPath: 'a', pidFile: 'p' }),
    /Unsupported host export transport/,
  );
});

test('authorized_keys upsert & revoke isolate individual agents', () => {
  let content = '';
  content = upsertAuthorizedKeys(content, {
    agentId: 'wb-a',
    publicKey: VALID_KEY_A,
    protocol: 'nfs_ganesha',
  });
  content = upsertAuthorizedKeys(content, {
    agentId: 'wb-b',
    publicKey: VALID_KEY_B,
    protocol: 'nfs_ganesha',
  });
  assert.match(content, new RegExp(`permitopen="127\\.0\\.0\\.1:2049".*# agent:wb-a`));
  assert.match(content, /permitopen="127\.0\.0\.1:2049".*# agent:wb-b/);

  // Re-granting wb-a replaces its line without duplicating.
  content = upsertAuthorizedKeys(content, {
    agentId: 'wb-a',
    publicKey: VALID_KEY_A,
    protocol: 'nfs_ganesha',
  });
  assert.equal(content.trim().split('\n').length, 2);

  // Revoking ONLY wb-a leaves wb-b intact.
  const afterRevoke = removeAuthorizedKey(content, 'wb-a');
  assert.ok(!afterRevoke.includes('# agent:wb-a'));
  assert.ok(afterRevoke.includes('# agent:wb-b'));

  // SSHFS key line disables port forwarding.
  const sshfsLine = renderAuthorizedKeyLine({
    agentId: 'wb-c',
    publicKey: VALID_KEY_A,
    protocol: 'sshfs',
  });
  assert.match(sshfsLine, /^no-port-forwarding,no-pty/);
});

test('known_hosts formatting and mount table parsing', () => {
  assert.equal(
    formatKnownHostsLine(HOST_IP, 2223, VALID_KEY_A),
    `[${HOST_IP}]:2223 ${VALID_KEY_A}\n`,
  );
  const mounts = parseMountTable(
    `/dev/vda /data ext4 rw 0 0\n127.0.0.1:/repo /workspace/repo nfs4 rw,vers=4.1 0 0\n`,
    '/workspace/repo',
  );
  assert.equal(mounts.length, 1);
  assert.equal(mounts[0].fstype, 'nfs4');

});

test('Sprites internal TCP transport validates *.sprite.internal hostnames and renders port 2222 sshd config', () => {
  const hostDns = 'workspace--pw-0123456789abcdef0123456789abcdef.sprite.internal';
  assert.equal(isSpritesInternalHost(hostDns), true);
  assert.equal(isSpritesInternalHost('workspace--pw-abc--p-123.sprite.internal'), true);
  assert.equal(isSpritesInternalHost('evil.example.com'), false);
  assert.equal(isSpritesInternalHost('workspace--bad;rm.sprite.internal'), false);
  assert.equal(validateTransport('sprites_internal'), 'sprites_internal');
  assert.throws(() => validateTransport('public_tcp'), /Unsupported host export transport/);

  const cfg = renderSshdConfig({
    protocol: 'nfs_ganesha',
    transport: 'sprites_internal',
    hostIp: '127.0.0.1',
    port: 2222,
    hostKeyPath: '/run/puppyone-workbench/export/keys/ssh_host_ed25519_key',
    authorizedKeysPath: '/run/puppyone-workbench/export/authorized_keys_nfs_ganesha',
    pidFile: '/run/puppyone-workbench/export/sshd_nfs_ganesha.pid',
  });
  assert.match(cfg, /Port 2222/);
  assert.match(cfg, /ListenAddress 0\.0\.0\.0/);
  assert.match(cfg, /PermitOpen 127\.0\.0\.1:2049/);
  assert.match(cfg, /ForceCommand \/bin\/false/);

  const known = formatKnownHostsLine(hostDns, 2222, VALID_KEY_A, { transport: 'sprites_internal' });
  assert.equal(known, `[${hostDns}]:2222 ${VALID_KEY_A}\n`);
  assert.throws(
    () => formatKnownHostsLine('evil.example.com', 2222, VALID_KEY_A, { transport: 'sprites_internal' }),
    /sprite\.internal/,
  );
});

test('stale PID, reboot, truncation and zombie cannot impersonate a live export process', async () => {
  const {readPid} = await import('./workbench-host-export.mjs');
  const values = {
    file: '42', 'file.identity': 'boot:42:217',
    '/proc/sys/kernel/random/boot_id': 'boot\n',
    '/proc/42/stat': '42 (name with ) spaces) S ' + '0 '.repeat(18) + '217 22',
  };
  const read = async key => values[key];
  assert.equal(await readPid('file', read), 42);
  for (const value of ['old:42:217', 'boot:42:3', undefined]) {
    values['file.identity'] = value;
    assert.equal(await readPid('file', read), null);
  }
  values['file.identity'] = 'boot:42:217';
  values['/proc/42/stat'] = values['/proc/42/stat'].replace(' S ', ' Z ');
  assert.equal(await readPid('file', read), null);
});
