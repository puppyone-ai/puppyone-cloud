/**
 * Windows unprivileged PowerShell bridge (counterpart to `workbench-shell.py`).
 *
 * Speaks the exact NDJSON protocol expected by `workbench-shell.mjs`:
 *   - Outbound: `{"type":"shell_data","stream":"stdout"|"stderr","data":"<base64>"}`
 *               `{"type":"shell_exit","status":<int>}`
 *   - Inbound:  `{"action":"input","data":"<base64>"}`
 *               `{"action":"resize","size":[cols,rows]}`
 *               `{"action":"eof"}`
 *               `{"action":"signal","signal":"INT"|"TERM"|"HUP"|"KILL"}`
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { killProcessGroup } from './platform/index.mjs';

function emit(kind, fields, cb) {
  process.stdout.write(JSON.stringify({ type: kind, ...fields }) + '\n', cb);
}

function resolvePowerShell() {
  const pwsh7 = `${process.env.ProgramFiles || 'C:\\Program Files'}\\PowerShell\\7\\pwsh.exe`;
  if (existsSync(pwsh7)) return pwsh7;
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  return `${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

function main(config) {
  const ps = resolvePowerShell();
  const args = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass'];
  if (config.command) {
    args.push('-NonInteractive', '-Command', config.command);
  } else {
    args.push('-NoExit', '-Command', '-');
  }

  const child = spawn(ps, args, {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let closedInput = false;
  if (config.command && !config.term) {
    closedInput = true;
    child.stdin.end();
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line) return;
    try {
      const frame = JSON.parse(line);
      if (frame.action === 'resize') {
        // Accepted cleanly; PowerShell stdio stream has no TIOCSWINSZ ioctl.
      } else if (frame.action === 'signal') {
        const name = frame.signal;
        if (!['INT', 'TERM', 'HUP', 'KILL'].includes(name)) {
          throw new Error('Invalid signal');
        }
        if (child.pid) {
          killProcessGroup(child.pid, name === 'KILL' || name === 'TERM' || name === 'HUP');
        }
        try { child.kill(); } catch {}
      } else if (frame.action === 'input' && !closedInput) {
        const payload = Buffer.from(frame.data, 'base64');
        child.stdin.write(payload);
      } else if (frame.action === 'eof' && !closedInput) {
        closedInput = true;
        child.stdin.end();
      }
    } catch {
      process.exit(1);
    }
  });

  child.stdout.on('data', (chunk) => {
    emit('shell_data', { stream: 'stdout', data: chunk.toString('base64') });
  });
  child.stderr.on('data', (chunk) => {
    emit('shell_data', { stream: 'stderr', data: chunk.toString('base64') });
  });
  child.stdin.on('error', () => {});

  const finish = (status) => {
    rl.close();
    emit('shell_exit', { status }, () => process.exit(0));
  };

  child.on('error', () => finish(1));
  child.on('close', (code) => {
    const status = typeof code === 'number' && code >= 0 ? code : 1;
    finish(status);
  });
}

const raw = process.argv[2];
if (!raw) process.exit(1);
main(JSON.parse(Buffer.from(raw, 'base64').toString('utf8')));
