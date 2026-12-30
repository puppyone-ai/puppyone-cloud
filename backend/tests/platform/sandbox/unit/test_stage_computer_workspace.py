import subprocess
from pathlib import Path

import pytest

from scripts.stage_computer_workspace import stage


def test_copy_requires_frozen_digest_and_never_merges_homes(tmp_path):
    source = tmp_path / "export"
    repo = source / "repo"
    repo.mkdir(parents=True)
    (repo / "tracked").write_text("contents")
    (repo / "untracked").write_text("draft")
    (repo / "alias").symlink_to("untracked")
    (source / "home").mkdir()
    (source / "home" / "secret").write_text("never copy")
    receipt = stage(source)
    assert receipt["files"] == 2 and "staged" not in receipt
    digest = receipt["sha256"]
    with pytest.raises(ValueError):
        stage(source, source, digest)
    staged = Path(stage(source, tmp_path, digest)["staged"])
    assert stage(staged) == receipt and not (staged / "home").exists()
    (repo / "untracked").write_text("later")
    with pytest.raises(ValueError):
        stage(source, tmp_path, digest)
    assert (staged / "repo" / "alias").read_text() == "draft"
    assert (repo / "untracked").read_text() == "later"


def test_no_external_links_or_shared_git_dirs(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / "escape").symlink_to("../another-user")
    with pytest.raises(ValueError, match="escapes"):
        stage(tmp_path)
    (repo / "escape").unlink()
    (repo / ".git").write_text("gitdir: ../other")
    with pytest.raises(ValueError, match="worktrees"):
        stage(tmp_path)


def test_history_index_and_untracked_content_are_verified_offline(tmp_path):
    source = tmp_path / "export"
    repo = source / "repo"
    repo.mkdir(parents=True)

    def git(*args):
        return subprocess.check_output(
            [
                "git",
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "-c",
                "core.hooksPath=/dev/null",
                *args,
            ],
            cwd=repo,
            text=True,
        ).strip()

    git("init", "-q", "-b", "workspace")
    (repo / "document").write_text("committed")
    git("add", "document")
    git("commit", "-qm", "first")
    blob = git("rev-parse", "HEAD:document")
    (repo / "document").write_text("staged")
    git("add", "document")
    (repo / "document").write_text("unstaged")
    (repo / "draft").write_text("untracked")
    before = git("status", "--porcelain")
    receipt = stage(source)
    copy = Path(stage(source, tmp_path, receipt["sha256"])["staged"])
    assert stage(copy) == receipt
    assert git("status", "--porcelain") == before
    assert (
        subprocess.check_output(
            ["git", "status", "--porcelain"], cwd=copy / "repo", text=True
        ).strip()
        == before
    )

    objects = repo / ".git" / "objects"
    alternate = objects / "info" / "alternates"
    alternate.write_text("/tmp/foreign")
    with pytest.raises(ValueError, match="self-contained"):
        stage(source)
    alternate.unlink()
    (objects / blob[:2] / blob[2:]).unlink()
    with pytest.raises(ValueError, match="integrity"):
        stage(source)


def test_reject_incomplete_or_nested_repository(tmp_path):
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    with pytest.raises(ValueError, match="Incomplete"):
        stage(tmp_path)
    (repo / "child").mkdir()
    (repo / "child" / ".git").write_text("gitdir: /tmp/other")
    with pytest.raises(ValueError, match="Nested"):
        stage(tmp_path)
