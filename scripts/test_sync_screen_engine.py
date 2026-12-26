"""Offline round trips between the two supported PuppyOne source layouts."""

import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import sync_screen_engine as engine


class ScreenEngineImport(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name) / "source"
        self.repo.mkdir()
        self.git("init", "-q")
        root = Path(temp.name) / "cloud"
        dest = root / "backend/agent-worker/screen/stream"
        redirect = patch.multiple(engine, ROOT=root, DEST=dest, LOCK=dest.parent / "stream.sha256")
        redirect.start()
        self.addCleanup(redirect.stop)

    def git(self, *args):
        return subprocess.check_output(
            ["git", "-C", self.repo, "-c", "user.email=tests@example.invalid",
             "-c", "user.name=Fixture", "-c", "core.autocrlf=false",
             "-c", "commit.gpgsign=false", *args],
        ).decode().strip()

    def commit(self, files):
        for name, data in files.items():
            path = self.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        self.git("add", "--", *files)
        self.git("commit", "-qm", "Engine fixture")
        return self.git("rev-parse", "HEAD")

    def snapshot(self, base):
        return {f"{base}/{name}": b"source\n" for name in (
            "Cargo.lock", "Cargo.toml", "build.rs", "src/lib.rs", "src/main.rs",
        )}

    def test_exact_import_test_edit_rejection_and_rollback(self):
        legacy = self.commit(self.snapshot(engine.LEGACY_SOURCE))
        engine.update(self.repo, legacy)
        self.assertEqual(engine.check(), legacy)
        test = "tests/regression/screen/unit/puppyone_stream/capture.rs"
        source = f'{engine.SOURCE}/src/capture.rs'
        new = self.snapshot(engine.SOURCE)
        new[source] = f'#[cfg(test)]\n#[path = "../../../../../{test}"]\nmod unit_tests;\n'.encode()
        new[test] = b"#[test] fn capture() {}\n"
        new["tests/regression/screen/unit/other/capture.rs"] = b"unrelated"
        current = self.commit(new)
        engine.update(self.repo, current)
        self.assertEqual(engine.check(), current)
        self.assertEqual((engine.DEST / "src/capture.rs").read_bytes(), new[source])
        self.assertEqual((engine.ROOT / test).read_bytes(), new[test])
        self.assertNotIn(b"unrelated", engine.snapshot().values())
        (engine.ROOT / test).write_bytes(b"local change")
        with self.assertRaisesRegex(SystemExit, "differs"):
            engine.update(self.repo, legacy)
        self.assertEqual((engine.ROOT / test).read_bytes(), b"local change")
        (engine.ROOT / test).write_bytes(new[test])
        engine.update(self.repo, legacy)
        self.assertEqual(engine.check(), legacy)
        self.assertFalse((engine.ROOT / test).exists())
        self.assertFalse((engine.DEST / "src/capture.rs").exists())

    def test_docker_checks_every_production_input_without_external_tests(self):
        files = self.snapshot(engine.SOURCE)
        files["tests/regression/screen/unit/puppyone_stream/capture.rs"] = b"test\n"
        current = self.commit(files)
        engine.update(self.repo, current)
        self.assertEqual(engine.check(), current)
        lines = engine.LOCK.read_text().splitlines()
        inputs = {line.split("  ", 1)[1] for line in lines if not line.startswith("#")}
        self.assertEqual(inputs, {
            path.relative_to(engine.DEST).as_posix()
            for path in engine.DEST.rglob("*") if path.is_file()
        })
        self.assertEqual(sum(line.startswith("# test ") for line in lines), 1)
        (engine.DEST / "src/main.rs").write_bytes(b"modified")
        with self.assertRaisesRegex(SystemExit, "differs"):
            engine.check()

    def test_missing_external_test_does_not_replace_pin(self):
        good = self.commit(self.snapshot(engine.LEGACY_SOURCE))
        engine.update(self.repo, good)
        new = self.snapshot(engine.SOURCE)
        new[f"{engine.SOURCE}/src/lib.rs"] = b'#[path = "../../../../../tests/missing.rs"]\n'
        broken = self.commit(new)
        with self.assertRaisesRegex(SystemExit, "Missing external"):
            engine.update(self.repo, broken)
        self.assertEqual(engine.check(), good)

    def test_no_fallback_when_new_layout_is_partial(self):
        self.commit(self.snapshot(engine.LEGACY_SOURCE))
        bad = self.commit({f"{engine.SOURCE}/Cargo.toml": b"incomplete\n"})
        with self.assertRaisesRegex(SystemExit, "Incomplete"):
            engine.update(self.repo, bad)
        self.assertFalse(engine.LOCK.exists())


if __name__ == "__main__":
    unittest.main()
