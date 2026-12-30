"""Inspect or stage one frozen workspace export. Never write to a live computer.

Run against the export of /workspace (not a disk or a home directory). The
default prints a receipt. Supply that receipt's digest and a staging parent for
a second pass. The destination is always new and is never promoted here.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import stat
import subprocess
import tempfile
from pathlib import Path


def verify_git(repo: Path) -> None:
    """Verify history and the index without loading the export's config or hooks."""
    git = repo / ".git"
    if not git.exists():
        return
    if not (git / "HEAD").is_file() or not (git / "objects").is_dir():
        raise ValueError("Incomplete Git export")
    # Use only refs, reflogs, the index and the object database. Never run
    # commands in the source checkout, load its filters or fetch missing blobs.
    with tempfile.TemporaryDirectory(prefix="computer-fsck-") as tmp:
        root = Path(tmp)
        for name in ("HEAD", "packed-refs", "index"):
            if (git / name).exists():
                shutil.copyfile(git / name, root / name)
        for folder in ("refs", "logs"):
            if (git / folder).is_dir():
                shutil.copytree(git / folder, root / folder)
        env = {
            "HOME": tmp,
            "PATH": os.environ["PATH"],
            "GIT_DIR": tmp,
            "GIT_OBJECT_DIRECTORY": str(git / "objects"),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_NO_LAZY_FETCH": "1",
            "GIT_NO_REPLACE_OBJECTS": "1",
        }
        result = subprocess.run(
            ["git", "-c", "protocol.allow=never", "fsck", "--full", "--no-dangling"],
            cwd=tmp,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=600,
            check=False,
        )
        if result.returncode:
            raise ValueError("Git integrity check failed. Re-export the complete repository.")


def _raise(error):
    raise error


def _entries(repo: Path):
    yield repo
    for directory, folders, files in os.walk(repo, onerror=_raise):
        folders.sort()
        for name in sorted(folders + files):
            item = Path(directory) / name
            relative = item.relative_to(repo)
            if name == ".git" and item != repo / ".git":
                raise ValueError("Nested Git repositories require independent exports")
            if relative.parts[0] == ".git":
                if (
                    item.is_symlink()
                    or relative.as_posix()
                    in {
                        ".git/commondir",
                        ".git/worktrees",
                        ".git/shallow",
                        ".git/objects/info/alternates",
                        ".git/objects/info/http-alternates",
                    }
                    or name.endswith(".promisor")
                ):
                    raise ValueError("Git metadata must be self-contained")
            yield item


def fingerprint(repo: Path) -> dict:
    digest = hashlib.sha256()
    size = files = 0
    device = repo.stat().st_dev
    for item in _entries(repo):
        info = item.lstat()
        if info.st_dev != device:
            raise ValueError("Nested volume requires a separate export")
        if stat.S_ISDIR(info.st_mode):
            content = "directory"
        elif stat.S_ISREG(info.st_mode):
            with item.open("rb") as stream:
                content = hashlib.file_digest(stream, "sha256").hexdigest()
            files += 1
            size += info.st_size
        elif stat.S_ISLNK(info.st_mode):
            target = os.readlink(item)
            if os.path.isabs(target) or not item.resolve().is_relative_to(repo):
                raise ValueError("Workspace link escapes the exported repository")
            content = ["link", target]
        else:
            raise ValueError("Device, FIFO or socket found in export")
        entry = [item.relative_to(repo).as_posix(), info.st_mode, content]
        digest.update(json.dumps(entry, separators=(",", ":")).encode() + b"\n")
    verify_git(repo)
    return {"files": files, "bytes": size, "sha256": digest.hexdigest()}


def stage(export: Path, parent: Path | None = None, expected: str | None = None) -> dict:
    repo = export.resolve(strict=True) / "repo"
    if repo.is_symlink() or not repo.is_dir():
        raise ValueError("Expected a frozen workspace export with its own repo directory")
    if (repo / ".git").is_file() or (repo / ".git").is_symlink():
        raise ValueError("Linked worktrees require their Git object store")
    manifest = fingerprint(repo)
    if parent is None and expected is None:
        return manifest
    if not expected or expected != manifest["sha256"] or parent is None:
        raise ValueError("Supply the reviewed digest and a separate staging directory")
    parent = parent.resolve(strict=True)
    if parent.is_relative_to(repo.parent):
        raise ValueError("Staging must be outside the source")
    if shutil.disk_usage(parent).free < manifest["bytes"]:
        raise ValueError("Insufficient staging space")
    staging = Path(tempfile.mkdtemp(dir=parent, prefix="computer-"))
    try:
        copy = staging / "repo"
        shutil.copytree(repo, copy, symlinks=True)
        if fingerprint(copy) != manifest or fingerprint(repo) != manifest:
            raise ValueError("Source changed or staged content differs")
        return {**manifest, "staged": str(staging)}
    except BaseException:
        # Only the fresh staging tree created above belongs to this command.
        shutil.rmtree(staging)
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("export", type=Path)
    parser.add_argument("--stage-under", type=Path)
    parser.add_argument("--expect-sha256")
    args = parser.parse_args()
    print(json.dumps(stage(args.export, args.stage_under, args.expect_sha256), sort_keys=True))
