import pytest

from src.infra.data_migrations.release import web


@pytest.mark.parametrize(("env", "branch"), [("production", "main"), ("staging", "qubits")])
def test_select_only_verified_web_source(monkeypatch, env, branch):
    run = {"head_branch": branch, "head_sha": "a" * 40, "conclusion": "success"}
    calls = {
        f"commits/{branch}": {"sha": "b" * 40},
        "actions/workflows/web-client.yml/runs?event=push&per_page=50": {"workflow_runs": [run]},
    }
    monkeypatch.setattr(web, "github", calls.__getitem__)
    monkeypatch.setattr(web, "web_tree", lambda sha: "same-web-tree")
    assert web.resolve(env) == "a" * 40
    monkeypatch.setattr(web, "web_tree", lambda sha: sha)
    with pytest.raises(RuntimeError):
        web.resolve(env)
    run["head_sha"] = "b" * 40
    assert web.resolve(env) == "b" * 40
    run["conclusion"] = "failure"
    with pytest.raises(RuntimeError):
        web.resolve(env)


def test_health_and_schedule_require_the_verified_public_revision(monkeypatch):
    monkeypatch.setattr(web, "resolve", lambda env: "a" * 40)
    monkeypatch.setattr(web, "current", lambda url: "a" * 40 if "qubits" in url else None)
    assert web.plan() == [{"environment": "production", "revision": "a" * 40}]
    web.verify(web.ORIGINS["staging"], "a" * 40, attempts=1)
    with pytest.raises(RuntimeError):
        web.verify(web.ORIGINS["production"], "a" * 40, attempts=1)
