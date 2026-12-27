"""Import a pinned PuppyOne Screen Server engine. Normal Cloud builds are offline from Git."""

import argparse
import hashlib
import posixpath
import re
import subprocess
from pathlib import Path

SOURCE = "server/modules/screen/stream"
LEGACY_SOURCE = "host/modules/screen/stream"
ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / "backend/agent-worker/screen/stream"
LOCK = DEST.parent / "stream.sha256"
CRATE_FILES = {"Cargo.toml", "Cargo.lock", "build.rs"}
# Both repositories place the crate at depth four. Mirror its external Rust
# tests at their original paths so every byte of src/ stays identical.
TEST_ROOTS = tuple(
    f"tests/regression/{domain}/{level}/puppyone_stream"
    for domain in ("screen", "hosts")
    for level in ("unit", "integration")
)


def destination(name):
    return (ROOT if name.startswith("tests/") else DEST) / name


def snapshot():
    names = set(CRATE_FILES)
    for root, parent in [(DEST / "src", DEST), *((ROOT / path, ROOT) for path in TEST_ROOTS)]:
        names.update(
            path.relative_to(parent).as_posix()
            for path in root.rglob("*")
            if path.is_file() and "__pycache__" not in path.parts
        )
    return {name: destination(name).read_bytes() for name in names if destination(name).is_file()}


def manifest(commit, files, source=SOURCE):
    lines = [f"# puppyone@{commit}:{source}"]
    for name, data in sorted(files.items()):
        # The Docker build context contains only the engine. Keep test hashes
        # in the same pin for check(), but make sha256sum check only files that
        # belong in the production build.
        prefix = "# test " if name.startswith("tests/") else ""
        lines.append(f"{prefix}{hashlib.sha256(data).hexdigest()}  {name}")
    return ("\n".join(lines) + "\n").encode()


def validate(files, source):
    if not CRATE_FILES | {"src/lib.rs", "src/main.rs"} <= files.keys():
        raise SystemExit("Incomplete Screen Server engine")
    for name, data in files.items():
        if not (name.startswith("src/") and name.endswith(".rs")):
            continue
        for link in re.findall(rb'#\[path\s*=\s*"([^"]+)"\]', data):
            relative = posixpath.normpath(posixpath.join(posixpath.dirname(name), link.decode()))
            if not relative.startswith("../"):
                continue
            test = posixpath.normpath(posixpath.join(source, relative))
            if test not in files or not test.startswith("tests/"):
                raise SystemExit(f"Missing external Screen Server test: {test}")


def check():
    contents = LOCK.read_bytes()
    match = re.fullmatch(rb"# puppyone@([a-f0-9]{40}):(.+)", contents.partition(b"\n")[0])
    if match:
        commit, source = (part.decode() for part in match.groups())
        files = snapshot()
        if source in (SOURCE, LEGACY_SOURCE) and manifest(commit, files, source) == contents:
            validate(files, source)
            return commit
    raise SystemExit("Screen engine differs from pin. Import the matching PuppyOne revision.")


def update(repo, revision):
    def git(*args):
        return subprocess.check_output(["git", "-C", repo, *args])

    commit = git("rev-parse", "--verify", "--end-of-options", revision + "^{commit}").decode().strip()
    entries = git("ls-tree", "-rz", "--name-only", commit, "--", SOURCE, LEGACY_SOURCE, *TEST_ROOTS)
    paths = [path.decode() for path in entries.split(b"\0") if path]
    source = SOURCE if any(path.startswith(SOURCE + "/") for path in paths) else LEGACY_SOURCE
    files = {}
    for path in paths:
        name = path.removeprefix(source + "/")
        if name.startswith(("src/", "tests/")) or name in CRATE_FILES:
            files[name] = git("show", f"{commit}:{path}")
    validate(files, source)
    if LOCK.exists():
        check()  # Do not overwrite hand edits.
    elif snapshot():
        raise SystemExit("Refusing to replace an unpinned Screen Server engine")
    for name in snapshot().keys() - files.keys():
        destination(name).unlink()
    for name, data in files.items():
        path = destination(name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    LOCK.write_bytes(manifest(commit, files, source))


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
