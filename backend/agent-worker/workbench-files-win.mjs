/**
 * Windows native workspace file helper (pure Node.js counterpart to `workbench-files.py`).
 *
 * Implements the exact `--stream` JSON-lines protocol of `workbench-files.py` without
 * requiring Python on Windows guests:
 *   - Confines every operation strictly inside `REPO_ROOT` (`C:\workspace\repo`).
 *   - Lists symlinks/reparse points as kind="symlink" but NEVER follows them.
 *   - Enforces optimistic concurrency (`expected_revision`), no-clobber creation & move,
 *     deflate transfer compression, and rejects elevated tokens.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';
import { atomicRename, isElevated, isPathInside, repoRoot } from './platform/index.mjs';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 10000;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

class ConflictError extends Error {
  constructor(message) {
    super(message);
    this.code = 'CONFLICT';
  }
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function splitParts(rawPath) {
  if (
    typeof rawPath !== 'string' ||
    Buffer.byteLength(rawPath, 'utf8') > 4096 ||
    rawPath.includes('\\') ||
    rawPath.includes('\0')
  ) {
    throw new Error('Invalid workspace path');
  }
  const names = rawPath ? rawPath.split('/') : [];
  for (const name of names) {
    if (
      !name ||
      name === '.' ||
      name === '..' ||
      name.toLowerCase() === '.git' ||
      name.endsWith(' ') ||
      name.endsWith('.') ||
      WINDOWS_RESERVED_RE.test(name) ||
      /[<>:"|?*]/.test(name)
    ) {
      throw new Error('Invalid workspace path');
    }
  }
  return names;
}

async function resolveConfinedDir(rootReal, names) {
  let current = rootReal;
  for (const name of names) {
    const next = path.join(current, name);
    const info = await lstat(next);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      const err = new Error('Invalid directory component');
      err.code = info.isSymbolicLink() ? 'ELOOP' : 'ENOTDIR';
      throw err;
    }
    const realNext = await realpath(next);
    if (!isPathInside(realNext, rootReal)) {
      throw new Error('Path escapes workspace root');
    }
    current = realNext;
  }
  return current;
}

function formatEntry(name, info) {
  let kind = 'special';
  if (info.isSymbolicLink()) kind = 'symlink';
  else if (info.isDirectory()) kind = 'directory';
  else if (info.isFile()) kind = 'file';
  const modifiedNs =
    typeof info.mtimeNs === 'bigint'
      ? info.mtimeNs.toString()
      : String(Math.round(info.mtimeMs * 1e6));
  return {
    name,
    kind,
    size: Number(info.size),
    modified_ns: modifiedNs,
  };
}

async function readRegularFile(rootReal, parentDir, name) {
  const fullPath = path.join(parentDir, name);
  const before = await lstat(fullPath, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile()) {
    throw new Error('Only regular files can be read');
  }
  const realFull = await realpath(fullPath);
  if (!isPathInside(realFull, rootReal)) {
    throw new Error('Path escapes workspace root');
  }
  if (Number(before.size) > MAX_BYTES) {
    throw new Error('File exceeds live editor limit');
  }
  const data = await readFile(fullPath);
  if (data.length > MAX_BYTES) {
    throw new Error('File exceeds live editor limit');
  }
  const after = await lstat(fullPath, { bigint: true });
  if (
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  ) {
    throw new ConflictError('File changed during read; retry');
  }
  return { data, info: after };
}

async function removeTree(parentDir, name, budget) {
  budget.remaining -= 1;
  if (budget.remaining < 0) {
    throw new Error('Directory mutation exceeds limit');
  }
  const fullPath = path.join(parentDir, name);
  const info = await lstat(fullPath);
  if (info.isSymbolicLink()) {
    await unlink(fullPath).catch(() => rmdir(fullPath));
    return;
  }
  if (info.isDirectory()) {
    const entries = await readdir(fullPath);
    for (const item of entries) {
      await removeTree(fullPath, item, budget);
    }
    await rmdir(fullPath);
  } else {
    await unlink(fullPath);
  }
}

// The file service serializes requests to one unprivileged helper. Never
// expose a partial destination or replace a file created during transfer.
const uploads = new Map();
const CHUNK_BYTES = 4 * 1024 * 1024;
async function discardUpload(id) {
  const entry = uploads.get(id);
  if (!entry) return;
  uploads.delete(id);
  clearTimeout(entry.expiry);
  await entry.file.close().catch(() => {});
  await unlink(entry.temp).catch(() => {});
}

async function uploadChunk(parentDir, name, request) {
  const { upload_id: id, offset, total_bytes: total, content_base64: encoded } = request;
  const data = Buffer.from(encoded, 'base64');
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)
      || !Number.isSafeInteger(offset) || !Number.isSafeInteger(total)
      || offset < 0 || offset >= total || total > 1_000_000_000
      || data.length !== Math.min(CHUNK_BYTES, total - offset)
      || data.toString('base64') !== encoded) throw new Error('Invalid upload range');
  const target = path.join(parentDir, name);
  let entry = uploads.get(id);
  if (!entry && offset === 0) {
    if (uploads.size >= 2) throw new Error('Too many unfinished uploads');
    await lstat(target).then(
      () => { throw new ConflictError('File already exists'); },
      err => { if (err.code !== 'ENOENT') throw err; },
    );
    const temp = path.join(parentDir, '.puppy-save-' + randomUUID().replaceAll('-', ''));
    entry = { file: await open(temp, 'wx', 0o600), temp, target, total, received: 0, hash: createHash('sha256') };
    uploads.set(id, entry);
  }
  if (!entry || entry.target !== target || entry.total !== total || entry.received !== offset) {
    throw new Error('Upload changed or expired');
  }
  clearTimeout(entry.expiry);
  entry.expiry = null;
  try {
    await entry.file.writeFile(data);
    entry.hash.update(data);
    entry.received += data.length;
    if (entry.received < total) {
      entry.expiry = setTimeout(() => void discardUpload(id), 300_000);
      entry.expiry.unref();
      return { size: entry.received };
    }
    await entry.file.sync();
    const opened = await entry.file.stat();
    const current = await lstat(entry.temp);
    if (!current.isFile() || current.ino !== opened.ino || current.size !== total) {
      throw new Error('Staged file changed');
    }
    await link(entry.temp, target);
    return { size: total, revision: entry.hash.digest('hex') };
  } finally {
    if (!entry.expiry || entry.received === total) await discardUpload(id);
  }
}

export async function executeWorkspaceFileOp(rootDir, request) {
  const rootInfo = await lstat(rootDir);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error('Invalid workspace root');
  }
  const rootReal = await realpath(rootDir);
  const names = splitParts(request.path ?? '');
  const action = request.action;

  if (action === 'list') {
    const dirPath = await resolveConfinedDir(rootReal, names);
    const dirEntries = await readdir(dirPath);
    const result = [];
    let incomplete = false;
    for (const itemName of dirEntries) {
      if (itemName.toLowerCase() === '.git') {
        incomplete = true;
        continue;
      }
      if (result.length >= MAX_ENTRIES) {
        throw new Error('Directory exceeds live listing limit');
      }
      try {
        const info = await lstat(path.join(dirPath, itemName), { bigint: true });
        result.push(formatEntry(itemName, info));
      } catch (err) {
        if (err?.code === 'ENOENT') {
          incomplete = true;
          continue;
        }
        throw err;
      }
    }
    result.sort((a, b) => {
      const aNotDir = a.kind !== 'directory' ? 1 : 0;
      const bNotDir = b.kind !== 'directory' ? 1 : 0;
      if (aNotDir !== bNotDir) return aNotDir - bNotDir;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    return { entries: result, incomplete, remove_if_revision: true, remove_empty_dir: true };
  }

  if (names.length === 0) {
    throw new Error('A file path is required');
  }

  const parentDir = await resolveConfinedDir(rootReal, names.slice(0, -1));
  const name = names[names.length - 1];

  if (action === 'read') {
    const { data, info } = await readRegularFile(rootReal, parentDir, name);
    return {
      ...formatEntry(name, info),
      content_base64: data.toString('base64'),
      revision: sha256Hex(data),
    };
  }

  if (action === 'upload_chunk') return uploadChunk(parentDir, name, request);

  if (action === 'write') {
    const expected = request.expected_revision ?? null;
    if (expected !== null && (typeof expected !== 'string' || expected.length !== 64)) {
      throw new Error('Invalid expected file revision');
    }
    if (typeof request.content_base64 !== 'string') {
      throw new Error('Missing content_base64');
    }
    let data = Buffer.from(request.content_base64, 'base64');
    // Strict base64 validation matching Python validate=True.
    if (
      request.content_base64.replace(/\s+/g, '') !== '' &&
      data.toString('base64') !== request.content_base64.replace(/\s+/g, '')
    ) {
      throw new Error('Invalid base64 payload');
    }
    const encoding = request.content_encoding ?? null;
    if (encoding !== null) {
      if (encoding !== 'deflate') {
        throw new Error('Unsupported file transfer encoding');
      }
      data = inflateSync(data, { maxOutputLength: MAX_BYTES + 1 });
    }
    if (data.length > MAX_BYTES) {
      throw new Error('File exceeds live editor limit');
    }

    let current = null;
    try {
      const existing = await readRegularFile(rootReal, parentDir, name);
      current = existing.data;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if ((current !== null ? sha256Hex(current) : null) !== expected) {
      throw new ConflictError('File changed since it was read');
    }

    const targetPath = path.join(parentDir, name);
    if (expected === null) {
      // Atomic no-clobber create via O_EXCL ('wx').
      const fh = await open(targetPath, 'wx');
      try {
        await fh.writeFile(data);
        await fh.sync();
      } finally {
        await fh.close();
      }
      return { revision: sha256Hex(data), size: data.length };
    }

    const tempPath = path.join(parentDir, `.puppy-save-${randomUUID().replaceAll('-', '')}`);
    const fh = await open(tempPath, 'wx');
    try {
      try {
        await fh.writeFile(data);
        await fh.sync();
      } finally {
        await fh.close();
      }
      let latest = null;
      try {
        const check = await readRegularFile(rootReal, parentDir, name);
        latest = check.data;
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      if ((latest !== null ? sha256Hex(latest) : null) !== expected) {
        throw new ConflictError('File changed during save');
      }
      await atomicRename(tempPath, targetPath);
      return { revision: sha256Hex(data), size: data.length };
    } finally {
      await unlink(tempPath).catch(() => {});
    }
  }

  if (action === 'remove_if_revision') {
    const expected = request.expected_revision;
    const source = await readRegularFile(rootReal, parentDir, name);
    if (source.info.nlink !== 1n || sha256Hex(source.data) !== expected) {
      throw new ConflictError('Source changed');
    }
    const original = path.join(parentDir, name);
    const stage = path.join(parentDir, '.puppy-move-' + randomUUID());
    const claimed = path.join(stage, 'entry');
    await mkdir(stage);
    try {
      await rename(original, claimed);
      try {
        const { data, info } = await readRegularFile(rootReal, stage, 'entry');
        if (info.dev !== source.info.dev || info.ino !== source.info.ino ||
            info.nlink !== 1n || sha256Hex(data) !== expected) {
          throw new ConflictError('Source changed');
        }
        await unlink(claimed);
      } catch (err) {
        // Exclusive restore. Leave the claim intact if the name was reused.
        await link(claimed, original);
        await unlink(claimed);
        throw err;
      }
    } finally {
      await rmdir(stage).catch(() => {});
    }
    return { removed_revision: expected };
  }
  if (action === 'remove_empty_dir') {
    const dir = await resolveConfinedDir(rootReal, names);
    await rmdir(dir);
    return { removed_empty_dir: true };
  }
  if (action === 'remove') {
    await removeTree(parentDir, name, { remaining: MAX_ENTRIES });
    return {};
  }

  if (action === 'move') {
    const destParts = splitParts(request.destination);
    if (destParts.length === 0) {
      throw new Error('Move target is required');
    }
    const targetDir = await resolveConfinedDir(rootReal, destParts.slice(0, -1));
    const srcPath = path.join(parentDir, name);
    const dstPath = path.join(targetDir, destParts[destParts.length - 1]);
    // Verify source exists and destination does not exist (no-clobber semantics).
    await lstat(srcPath);
    let dstExists = false;
    try {
      await lstat(dstPath);
      dstExists = true;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (dstExists) {
      const err = new Error('Destination already exists');
      err.code = 'EEXIST';
      throw err;
    }
    await atomicRename(srcPath, dstPath);
    return {};
  }

  if (action === 'mkdir') {
    const dirPath = path.join(parentDir, name);
    await mkdir(dirPath);
    return {};
  }

  throw new Error('Unknown workspace file operation');
}

export async function runOperation(request, rootDir = repoRoot) {
  try {
    let value = await executeWorkspaceFileOp(rootDir, request);
    if (request.action === 'read' && request.transfer_encoding === 'deflate') {
      const raw = Buffer.from(value.content_base64, 'base64');
      const packed = deflateSync(raw, { level: 1 });
      if (packed.length + 64 < raw.length) {
        value = {
          ...value,
          content_base64: packed.toString('base64'),
          content_encoding: 'deflate',
        };
      }
    }
    return { result: value };
  } catch (error) {
    if (error instanceof ConflictError || error?.code === 'CONFLICT') {
      return { error: 'file_conflict', message: error.message };
    }
    if (error?.code === 'ENOENT') {
      return { error: 'file_not_found' };
    }
    if (error?.code === 'EEXIST') {
      return { error: 'file_conflict' };
    }
    return { error: 'file_operation_rejected' };
  }
}

const isDirectRun = Boolean(
  process.argv[1] &&
    (import.meta.url === pathToFileURL(process.argv[1]).href ||
      (process.platform === 'win32' &&
        path.win32.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
          path.win32.resolve(process.argv[1]).toLowerCase())),
);

if (isDirectRun) {
  if (isElevated() && process.env.PUPPYONE_ALLOW_ELEVATED_FILE_HELPER_TEST !== '1') {
    throw new Error('Native file operations require unprivileged workspace ownership');
  }
  const rootDir = process.env.PUPPYONE_REPO_ROOT || repoRoot;
  if (process.argv.slice(2).join(' ') === '--stream') {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      const req = JSON.parse(line);
      const res = await runOperation(req, rootDir);
      process.stdout.write(JSON.stringify(res) + '\n');
    }
  } else {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const req = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const res = await runOperation(req, rootDir);
    process.stdout.write(JSON.stringify(res));
  }
}
