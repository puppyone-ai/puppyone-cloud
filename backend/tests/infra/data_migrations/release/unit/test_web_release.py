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


def test_authenticated_github_read_never_sends_token_to_health_or_redirect(monkeypatch):
    from io import BytesIO

    calls = []

    def open_request(request, timeout):
        calls.append((request.host, request.get_header("Authorization"), request.headers))
        return BytesIO(b'{"status":"ok","webRevision":"accepted"}')

    monkeypatch.setenv("WEB_GITHUB_TOKEN", "read-only")
    monkeypatch.setattr(web, "urlopen", open_request)
    web.github("commits/main")
    assert web.current(web.ORIGINS["production"]) == "accepted"
    assert [call[:2] for call in calls] == [
        ("api.github.com", "Bearer read-only"),
        ("try.puppyone.ai", None),
    ]
    assert all("Authorization" not in forwarded for _, _, forwarded in calls)


def test_github_retries_public_query_when_installation_is_scoped(monkeypatch):
    from io import BytesIO

    calls = []

    def open_request(request, timeout):
        calls.append((request.full_url, request.get_header("Authorization")))
        if len(calls) == 1:
            raise web.HTTPError(request.full_url, 403, "Forbidden", {}, None)
        if len(calls) == 2:
            raise web.HTTPError(request.full_url, 503, "Unavailable", {}, None)
        return BytesIO(b'{"sha":"verified"}')

    monkeypatch.setenv("WEB_GITHUB_TOKEN", "read-only")
    monkeypatch.setattr(web, "urlopen", open_request)
    monkeypatch.setattr(web.time, "sleep", lambda _: None)
    assert web.github("commits/main") == {"sha": "verified"}
    assert len({url for url, _ in calls}) == 1
    assert [token for _, token in calls] == ["Bearer read-only", None, None]


def test_transient_failures_are_bounded(monkeypatch):
    sleeps = []

    def offline(request, timeout):
        raise TimeoutError()

    monkeypatch.setattr(web, "urlopen", offline)
    monkeypatch.setattr(web.time, "sleep", sleeps.append)
    with pytest.raises(TimeoutError):
        web.github("commits/main")
    assert sleeps == [1, 2, 4]
