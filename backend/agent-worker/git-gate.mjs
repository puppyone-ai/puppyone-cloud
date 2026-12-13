#!/usr/bin/env node
/**
 * Cross-platform One-Workspace, One-Branch Git Gate (runs on Linux and Windows).
 *
 * Mirrors `git-gate.sh` rule-for-rule: refuses commands that would move this
 * Workspace off its branch BEFORE Git touches a file, while allowing ordinary
 * commits, status, diff, and file-restoring `git checkout -- <path>`.
 */
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoRoot, resolveRealGit } from './platform/index.mjs';

function normalizeRepoPath(p) {
  if (!p) return '';
  let resolved;
  try {
    resolved = realpathSync.native(p);
  } catch {
    resolved = path.resolve(p);
  }
  let normalized = resolved.replaceAll('\\', '/').replace(/\/+$/, '');
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

export function evaluateGitGate(args, { realGit, root = repoRoot, cwd = process.cwd(), env = process.env } = {}) {
  const gitBinary = realGit || process.env.PUPPYONE_REAL_GIT || resolveRealGit();
  const targetRoot = normalizeRepoPath(root);

  const global = [];
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '-c') {
      const next = args[i + 1] ?? '';
      if (next.startsWith('alias.')) {
        return { allowed: false, blocked: 'git -c alias.*' };
      }
      global.push(arg, next);
      i += 2;
    } else if (
      ['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env'].includes(arg)
    ) {
      global.push(arg, args[i + 1] ?? '');
      i += 2;
    } else if (arg.startsWith('-')) {
      global.push(arg);
      i += 1;
    } else {
      break;
    }
  }

  if (i >= args.length) {
    return { allowed: true };
  }

  const runReal = (subArgs) =>
    spawnSync(gitBinary, [...global, ...subArgs], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });

  let sub = args[i];
  let rest = args.slice(i + 1);

  const aliasRes = runReal(['config', '--get', `alias.${sub}`]);
  const expansion = (aliasRes.stdout || '').trim();
  if (expansion && !expansion.startsWith('!')) {
    const words = expansion.split(/\s+/).filter(Boolean);
    if (words.length > 0) {
      sub = words[0];
      rest = [...words.slice(1), ...rest];
    }
  }

  const inWorkspace = () => {
    const topRes = runReal(['rev-parse', '--show-toplevel']);
    if (topRes.status !== 0) return false;
    return normalizeRepoPath((topRes.stdout || '').trim()) === targetRoot;
  };

  const checkoutMovesHead = () => {
    const positional = [];
    for (const x of rest) {
      if (x === '--') return false;
      if (
        ['-b', '-B', '--orphan', '--detach', '-d', '-t', '--track'].includes(x) ||
        x.startsWith('--orphan=') ||
        x.startsWith('--track=')
      ) {
        return true;
      }
      if (
        ['-p', '--patch', '--ours', '--theirs', '--pathspec-from-file'].includes(x) ||
        x.startsWith('--pathspec-from-file=')
      ) {
        return false;
      }
      if (x === '-') return true;
      if (x.startsWith('-')) continue;
      positional.push(x);
    }
    if (positional.length !== 1) return false;
    const target = positional[0];
    if (target === 'HEAD') return false;
    const headRes = runReal(['symbolic-ref', '-q', 'HEAD']);
    if (`refs/heads/${target}` === (headRes.stdout || '').trim()) return false;
    const verifyRes = runReal(['rev-parse', '--verify', '-q', `${target}^{commit}`]);
    return verifyRes.status === 0;
  };

  let blocked = '';
  switch (sub) {
    case 'switch':
    case 'rebase':
    case 'bisect':
    case 'update-ref':
      blocked = `git ${sub}`;
      break;
    case 'symbolic-ref': {
      let positional = 0;
      for (const x of rest) {
        if (x === '-d' || x === '--delete') positional = 2;
        else if (x === '-m') continue;
        else if (x.startsWith('-')) continue;
        else positional += 1;
      }
      if (positional >= 2) blocked = 'git symbolic-ref';
      break;
    }
    case 'worktree':
      if (rest[0] === 'add') blocked = 'git worktree add';
      break;
    case 'stash':
      if (rest[0] === 'branch') blocked = 'git stash branch';
      break;
    case 'branch':
      for (const x of rest) {
        if (['-m', '-M', '--move'].includes(x)) blocked = 'git branch -m';
      }
      break;
    case 'checkout':
      if (checkoutMovesHead()) blocked = 'git checkout';
      break;
  }

  if (blocked && inWorkspace()) {
    return { allowed: false, blocked };
  }
  return { allowed: true };
}

export function runGitGate(args, opts = {}) {
  const decision = evaluateGitGate(args, opts);
  if (!decision.allowed) {
    process.stderr.write(
      `puppyone: this Workspace stays on one branch, so \`${decision.blocked}\` is not available here.\n` +
        'Commit on the current branch; your work is saved to the cloud automatically.\n',
    );
    return 1;
  }
  const gitBinary = opts.realGit || process.env.PUPPYONE_REAL_GIT || resolveRealGit();
  const result = spawnSync(gitBinary, args, {
    cwd: opts.cwd || process.cwd(),
    env: opts.env || process.env,
    stdio: 'inherit',
    windowsHide: false,
  });
  if (result.error) {
    process.stderr.write(`${result.error.message}\n`);
    return 1;
  }
  return result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = runGitGate(process.argv.slice(2), {
    realGit: process.env.PUPPYONE_REAL_GIT || resolveRealGit(),
    root: process.env.PUPPYONE_REPO_ROOT || repoRoot,
  });
  process.exit(code);
}
