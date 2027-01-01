// Offline build probe. Never sign in or send a request to a computer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function verifyHeadlessCli(binary, run = execFileSync) {
  const read = (...args) => run(binary, args, {
    encoding: 'utf8', timeout: 15000, maxBuffer: 512 * 1024, shell: false,
  }).trimEnd();
  const info = JSON.parse(read('version', '--json'));
  assert.equal(info.distribution, 'native');
  assert.equal(info.apps_protocol, 2, 'Headless Apps v2 required');
  assert.match(info.cli, /^\d+\.\d+\.\d+/);
  const help = read('--help');
  assert.ok(help.includes('-c COMPUTER apps ls') && help.includes('-c COMPUTER run'));
  const lines = read('skill').split(/\r?\n/);
  assert.equal(lines[0], '[puppyone:skill] usage guide v' + info.cli);
  assert.equal(lines.at(-1), '[puppyone:skill] end of guide v' + info.cli);
  assert.ok(lines.some(line => line.includes('apps ls --available')));
  return info;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(verifyHeadlessCli('/usr/local/bin/puppyone')));
}
