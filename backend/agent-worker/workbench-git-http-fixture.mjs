/** Disposable stock Git CGI fixture; production still uses the native host adapter. */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildGitEnv, resolveRealGit } from './platform/index.mjs';
const exec = promisify(execFile);
export async function gitHttpFixture(format) {
  const gitBinary = resolveRealGit();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'workbench-git-remote-'));
  const seed = path.join(directory, 'seed'), remote = path.join(directory, 'git', 'fixture.git');
  const command = async (cwd, ...args) =>
    (await exec(gitBinary, ['-c', 'core.autocrlf=false', ...args], { cwd, windowsHide: true })).stdout.trim();
  try {
    await mkdir(seed); await mkdir(path.join(directory, 'git'));
    await command(seed, 'init', `--object-format=${format}`, '--initial-branch=main', '.');
    await writeFile(path.join(seed, 'note'), 'cloud starting point');
    await command(seed, 'add', '.');
    await command(seed, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Seed');
    const base = await command(seed, 'rev-parse', 'HEAD');
    await command(directory, 'clone', '--bare', seed, remote);
    return { base, command: (...args) => command(remote, ...args), close: () => rm(directory, {recursive:true, force:true}),
      advance: async contents => {
        // A Workspace may have published since the last advance.
        await command(seed, 'pull', '--ff-only', remote, 'main');
        await writeFile(path.join(seed, 'note'), contents);
        await command(seed, 'add', '.');
        await command(seed, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Remote writer');
        await command(seed, 'push', remote, 'HEAD:refs/heads/main');
        return command(seed, 'rev-parse', 'HEAD');
      },
      exchange: frame => new Promise((resolve, reject) => {
        const url = new URL(frame.path, 'http://127.0.0.1'), body = Buffer.from(frame.body, 'base64');
        const child = spawn(gitBinary, ['http-backend'], { cwd: directory, env: {
          ...buildGitEnv(),
          GIT_PROJECT_ROOT: directory, GIT_HTTP_EXPORT_ALL: '1',
          GIT_PROTOCOL: frame.protocol || '', REQUEST_METHOD: frame.method, PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1), REMOTE_USER: 'fixture', REMOTE_ADDR: '127.0.0.1',
          CONTENT_TYPE: `application/x-${url.pathname.split('/').at(-1)}-request`, CONTENT_LENGTH: String(body.length),
        }, stdio: ['pipe','pipe','pipe'], windowsHide: true });
        const output = []; let stderr = '';
        child.stdout.on('data', data => output.push(data)); child.stderr.on('data', data => {stderr += data;});
        child.once('error', reject);
        // Git can close its input as soon as it has decoded a complete request.
        // Drain stdout before parsing headers, even if stdin closed first.
        child.stdin.on('error', error => {
          if (error.code !== 'EPIPE') reject(error);
        });
        child.once('close', (code, signal) => {
          if (code !== 0) return reject(new Error(`Stock Git CGI ${signal || code}: ${stderr}`));
          const response = Buffer.concat(output), split = response.indexOf('\r\n\r\n');
          if (split < 0) return reject(new Error('Missing Git CGI headers'));
          const headers = response.subarray(0, split).toString();
          resolve({ status: Number(headers.match(/^Status: (\d+)/im)?.[1] || 200),
            content_type: headers.match(/^Content-Type: (.+)\r?$/im)?.[1].trim() || 'application/octet-stream',
            body: response.subarray(split+4).toString('base64') });
        });
        child.stdin.end(body);
      }) };
  } catch (error) { await rm(directory, {recursive:true, force:true}); throw error; }
}
