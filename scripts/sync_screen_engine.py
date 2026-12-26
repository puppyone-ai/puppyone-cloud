"""Import a pinned PuppyOne Screen Server engine. Normal Cloud builds are offline from Git."""

import argparse
import hashlib
import subprocess
from pathlib import Path

SOURCE = "host/modules/screen/stream"
DEST = Path(__file__).resolve().parents[1] / "backend/agent-worker/screen/stream"
LOCK = DEST.parent / "stream.sha256"


def snapshot():
    return {
        path.relative_to(DEST).as_posix(): path.read_bytes()
        for base in ("Cargo.toml", "Cargo.lock", "build.rs", "src")
        for path in ([DEST / base] if base != "src" else (DEST / base).rglob("*"))
        if path.is_file() and "__pycache__" not in path.parts
    }


def manifest(commit, files):
    lines = [f"# puppyone@{commit}:{SOURCE}"]
    for name, data in sorted(files.items()):
        lines.append(f"{hashlib.sha256(data).hexdigest()}  {name}")
    return ("\n".join(lines) + "\n").encode()


def check():
    contents = LOCK.read_bytes()
    commit = contents.splitlines()[0].decode().partition("@")[2].partition(":")[0]
    if len(commit) != 40 or manifest(commit, snapshot()) != contents:
        raise SystemExit("Screen engine differs from pin. Import the matching PuppyOne revision.")
    return commit


def update(repo, revision):
    def git(*args):
        return subprocess.check_output(["git", "-C", repo, *args])

    commit = git("rev-parse", "--verify", "--end-of-options", revision + "^{commit}").decode().strip()
    subtree = f"{commit}:{SOURCE}"
    files = {}
    for name in git("ls-tree", "-r", "--name-only", subtree).decode().splitlines():
        if name.startswith("src/") or name in {"Cargo.toml", "Cargo.lock", "build.rs"}:
            files[name] = git("show", f"{subtree}/{name}")
    if not {"Cargo.toml", "Cargo.lock", "build.rs", "src/lib.rs", "src/main.rs"} <= files.keys():
        raise SystemExit("Incomplete Screen Server engine")
    if LOCK.exists():
        check()  # Do not overwrite hand edits.
    for name in snapshot().keys() - files.keys():
        (DEST / name).unlink()
    for name, data in files.items():
        path = DEST / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    LOCK.write_bytes(manifest(commit, files))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--import-from", type=Path)
    parser.add_argument("--revision", default="HEAD")
    args = parser.parse_args()
    if args.import_from:
        update(args.import_from, args.revision)
    print("Screen Server engine pinned to PuppyOne", check())
