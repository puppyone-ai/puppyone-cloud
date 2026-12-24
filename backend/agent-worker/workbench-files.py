"""Native workspace file operations, confined with directory descriptors.

Symlinks are listed but never followed by the browser API. Bash retains native
semantics. The helper runs as the same unprivileged file owner as every task.
"""
import base64
import contextlib
import hashlib
import json
import os
import shutil
import stat
import sys
import tempfile
import time
import uuid
import zlib

MAX_BYTES = 8 * 1024 * 1024
MAX_ENTRIES = 10000
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


class Conflict(Exception):
    pass


def parts(path):
    if not isinstance(path, str) or len(path.encode()) > 4096 or '\\' in path or '\0' in path:
        raise ValueError('Invalid workspace path')
    names = path.split('/') if path else []
    if any(name in ('', '.', '..', '.git') for name in names):
        raise ValueError('Invalid workspace path')
    return names


def directory(root, names):
    result = os.dup(root)
    try:
        for name in names:
            next_fd = os.open(name, DIRECTORY, dir_fd=result)
            os.close(result)
            result = next_fd
        return result
    except BaseException:
        os.close(result)
        raise


def version(data):
    return hashlib.sha256(data).hexdigest()


def read(parent, name):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    try:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode):
            raise ValueError('Only regular files can be read')
        if before.st_size > MAX_BYTES:
            raise ValueError('File exceeds live editor limit')
        with os.fdopen(os.dup(fd), 'rb') as stream:
            data = stream.read(MAX_BYTES + 1)
        after = os.fstat(fd)
        if len(data) > MAX_BYTES:
            raise ValueError('File exceeds live editor limit')
        if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
            raise Conflict('File changed during read; retry')
        return data, after
    finally:
        os.close(fd)


def entry(name, info):
    kind = 'directory' if stat.S_ISDIR(info.st_mode) else 'file' if stat.S_ISREG(info.st_mode) else 'symlink' if stat.S_ISLNK(info.st_mode) else 'special'
    return {'name': name, 'kind': kind, 'size': info.st_size, 'modified_ns': str(info.st_mtime_ns)}


def remove(parent, name, budget):
    budget[0] -= 1
    if budget[0] < 0:
        raise ValueError('Directory mutation exceeds limit')
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if stat.S_ISDIR(info.st_mode):
        child = os.open(name, DIRECTORY, dir_fd=parent)
        try:
            with os.scandir(child) as entries:
                for item in entries:
                    remove(child, item.name, budget)
        finally:
            os.close(child)
        os.rmdir(name, dir_fd=parent)
    else:
        os.unlink(name, dir_fd=parent)


def move(parent, name, target, destination):
    # Linux no-clobber rename is atomic even if another tool creates the target.
    import ctypes
    library = ctypes.CDLL(None, use_errno=True)
    rename = library.renameatx_np if sys.platform == "darwin" else library.renameat2
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    exclusive = 4 if sys.platform == "darwin" else 1  # RENAME_EXCL / RENAME_NOREPLACE
    if rename(parent, os.fsencode(name), target, os.fsencode(destination), exclusive) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def remove_if_revision(parent, name, expected):
    data, original = read(parent, name)
    if original.st_nlink != 1 or version(data) != expected:
        raise Conflict('Source changed')
    # Claim the entry, then recheck the inode and bytes. Never unlink a
    # replacement at the original path or overwrite it during recovery.
    claimed = '.puppy-move-' + uuid.uuid4().hex
    move(parent, name, parent, claimed)
    try:
        data, current = read(parent, claimed)
        if not os.path.samestat(original, current) or current.st_nlink != 1 or version(data) != expected:
            raise Conflict('Source changed')
        os.unlink(claimed, dir_fd=parent)
    except BaseException:
        move(parent, claimed, parent, name)
        raise
    return {'removed_revision': expected}


# One serial file helper owns these open, anonymous staging files. A
# disconnected upload never appears in the working tree. Bound abandoned
# disk use, reclaim it on the next upload, and let process exit close all FDs.
CHUNK_BYTES = 4 * 1024 * 1024
uploads = {}


def upload_chunk(parent, name, request):
    now = time.monotonic()
    for key, entry in list(uploads.items()):
        if now - entry["seen"] > 300:
            uploads.pop(key)["file"].close()

    key = str(uuid.UUID(request["upload_id"]))
    total, offset = request["total_bytes"], request["offset"]
    data = base64.b64decode(request["content_base64"], validate=True)
    if not (0 <= offset < total <= 1_000_000_000 and len(data) == min(CHUNK_BYTES, total - offset)):
        raise ValueError("Invalid upload range")
    info = os.fstat(parent)
    target = (info.st_dev, info.st_ino, request["path"], total)
    if offset == 0 and key not in uploads:
        if len(uploads) >= 2:
            raise ValueError("Too many unfinished uploads")
        try:
            os.stat(name, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise Conflict("File already exists")
        try:
            fd = os.open(".", os.O_RDWR | os.O_TMPFILE, 0o600, dir_fd=parent)
            stream = os.fdopen(fd, "w+b")
        except (AttributeError, OSError):
            stream = tempfile.TemporaryFile()  # noqa: SIM115 - held across chunks until commit or expiry
        uploads[key] = {"file": stream, "target": target, "hash": hashlib.sha256(), "seen": now}
    entry = uploads.get(key)
    if not entry or entry["target"] != target or entry["file"].tell() != offset:
        raise ValueError("Upload changed or expired")
    stream = entry["file"]
    keep = False
    try:
        stream.write(data)
        entry["hash"].update(data)
        entry["seen"] = now
        if stream.tell() < total:
            keep = True
            return {"size": stream.tell()}
        stream.flush()
        os.fsync(stream.fileno())
        try:
            # Linux O_TMPFILE can be linked directly without a second copy.
            os.link(
                f"/proc/self/fd/{stream.fileno()}", name, dst_dir_fd=parent, follow_symlinks=True
            )
        except FileExistsError:
            raise
        except OSError:
            # Other filesystems: use the same no-clobber commit as a small save.
            temporary = ".puppy-save-" + uuid.uuid4().hex
            fd = os.open(
                temporary,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                0o600,
                dir_fd=parent,
            )
            try:
                with os.fdopen(fd, "wb") as staging:
                    stream.seek(0)
                    shutil.copyfileobj(stream, staging, CHUNK_BYTES)
                    staging.flush()
                    os.fsync(staging.fileno())
                os.link(
                    temporary, name, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False
                )
            finally:
                os.unlink(temporary, dir_fd=parent)
        os.fsync(parent)
        return {"size": total, "revision": entry["hash"].hexdigest()}
    finally:
        if not keep:
            uploads.pop(key)["file"].close()


def execute(root, request):
    names = parts(request.get("path", ""))
    action = request["action"]
    if action == 'list':
        fd = directory(root, names)
        try:
            result = []
            incomplete = False
            with os.scandir(fd) as entries:
                for item in entries:
                    if item.name == '.git':
                        incomplete = True
                        continue
                    if len(result) >= MAX_ENTRIES:
                        raise ValueError('Directory exceeds live listing limit')
                    try:
                        result.append(entry(item.name, item.stat(follow_symlinks=False)))
                    except FileNotFoundError:
                        incomplete = True
            return {'remove_if_revision': True, 'remove_empty_dir': True, 'incomplete': incomplete,
                    'entries': sorted(result, key=lambda e: (e['kind'] != 'directory', e['name']))}
        finally:
            os.close(fd)
    if not names:
        raise ValueError('A file path is required')
    parent = directory(root, names[:-1])
    try:
        name = names[-1]
        if action == 'read':
            data, info = read(parent, name)
            return {**entry(name, info), 'content_base64': base64.b64encode(data).decode(), 'revision': version(data)}
        if action == 'upload_chunk':
            return upload_chunk(parent, name, request)
        if action == 'write':
            expected = request.get('expected_revision')
            if expected is not None and (not isinstance(expected, str) or len(expected) != 64):
                raise ValueError('Invalid expected file revision')
            data = base64.b64decode(request['content_base64'], validate=True)
            encoding = request.get('content_encoding')
            if encoding is not None:
                if encoding != 'deflate':
                    raise ValueError('Unsupported file transfer encoding')
                decoder = zlib.decompressobj()
                data = decoder.decompress(data, MAX_BYTES + 1)
                if not decoder.eof or decoder.unconsumed_tail or decoder.unused_data:
                    raise ValueError('Invalid file transfer framing')
            if len(data) > MAX_BYTES:
                raise ValueError('File exceeds live editor limit')
            try:
                current, info = read(parent, name)
            except FileNotFoundError:
                current, info = None, None
            if (version(current) if current is not None else None) != expected:
                raise Conflict('File changed since it was read')
            temporary = '.puppy-save-' + uuid.uuid4().hex
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
            try:
                with os.fdopen(fd, 'wb') as stream:
                    stream.write(data)
                    stream.flush()
                    if info:
                        os.fchmod(stream.fileno(), stat.S_IMODE(info.st_mode))
                    os.fsync(stream.fileno())
                # Detect intervening native saves. Arbitrary Bash does not obey an
                # advisory UI lock: this is optimistic conflict detection, not a
                # distributed transaction over uncooperative POSIX writers.
                try:
                    latest, _ = read(parent, name)
                except FileNotFoundError:
                    latest = None
                if (version(latest) if latest is not None else None) != expected:
                    raise Conflict('File changed during save')
                if expected is None:
                    # No-clobber creation; rename would overwrite a concurrent creator.
                    os.link(temporary, name, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
                    os.unlink(temporary, dir_fd=parent)
                else:
                    os.replace(temporary, name, src_dir_fd=parent, dst_dir_fd=parent)
                os.fsync(parent)
                return {'revision': version(data), 'size': len(data)}
            finally:
                with contextlib.suppress(FileNotFoundError):
                    os.unlink(temporary, dir_fd=parent)
        if action == 'remove_if_revision':
            return remove_if_revision(parent, name, request.get('expected_revision'))
        if action == 'remove_empty_dir':
            os.rmdir(name, dir_fd=parent)
            return {'removed_empty_dir': True}
        if action == 'remove':
            remove(parent, name, [MAX_ENTRIES])
            return {}
        if action == 'move':
            destination = parts(request.get('destination'))
            if not destination:
                raise ValueError('Move target is required')
            target = directory(root, destination[:-1])
            try:
                move(parent, name, target, destination[-1])
            finally:
                os.close(target)
            return {}
        if action == 'mkdir':
            os.mkdir(name, mode=0o755, dir_fd=parent)
            return {}
        raise ValueError('Unknown workspace file operation')
    finally:
        os.close(parent)


def operation(request):
    root = os.open('/workspace/repo', DIRECTORY)
    try:
        try:
            value = execute(root, request)
            # Optional wire encoding, independent of native file semantics. Old
            # callers and incompressible bytes retain the original response.
            if request['action'] == 'read' and request.get('transfer_encoding') == 'deflate':
                raw = base64.b64decode(value['content_base64'])
                packed = zlib.compress(raw, level=1)
                if len(packed) + 64 < len(raw):
                    value = {**value, 'content_base64': base64.b64encode(packed).decode(),
                             'content_encoding': 'deflate'}
            result = {'result': value}
        except Conflict as error:
            result = {'error': 'file_conflict', 'message': str(error)}
        except FileNotFoundError:
            result = {'error': 'file_not_found'}
        except FileExistsError:
            result = {'error': 'file_conflict'}
        except (ValueError, OSError, zlib.error):
            result = {'error': 'file_operation_rejected'}
        return result
    finally:
        os.close(root)


if __name__ == '__main__':
    if os.getuid() != 1000:
        raise PermissionError('Native file operations require workspace ownership')
    if sys.argv[1:] == ['--stream']:
        while raw := sys.stdin.buffer.readline(MAX_BYTES * 2):
            if not raw.endswith(b'\n'):
                raise ValueError('File request exceeds limit')
            print(json.dumps(operation(json.loads(raw))), flush=True)
    else:
        sys.stdout.write(json.dumps(operation(json.loads(sys.stdin.buffer.read(MAX_BYTES * 2)))))
