from pathlib import Path

import pytest

from scripts.stage_computer_workspace import stage


def test_copy_requires_frozen_digest_and_never_merges_homes(tmp_path):
    source = tmp_path / "export"
    repo = source / "repo"
    (repo / ".git" / "refs").mkdir(parents=True)
    (repo / ".git" / "HEAD").write_text("ref: refs/heads/workspace")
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
