"""Release acceptance prepares its account the way a new user does."""

import httpx
import pytest

from src.infra.data_migrations.release import acceptance


def test_claims_the_trial_before_it_needs_agent_credit(monkeypatch):
    seen = []

    def respond(request):
        seen.append((request.method, request.url.path))
        if request.url.path == "/health":
            return httpx.Response(200, json={"status": "ready"})
        if request.url.path.endswith("/auth/login"):
            return httpx.Response(200, json={"access_token": "token"})
        if request.url.path.endswith("/ai/trial"):
            return httpx.Response(200, json={"balance_micro_usd": 1})
        if request.method == "GET" and request.url.path.endswith("/projects/"):
            return httpx.Response(200, json={"data": []})
        return httpx.Response(500)

    client = httpx.Client
    monkeypatch.setattr(
        acceptance.httpx,
        "Client",
        lambda **options: client(transport=httpx.MockTransport(respond), **options),
    )

    with pytest.raises(RuntimeError):
        acceptance.accept(
            {
                "api_url": "https://cloud.example",
                "email": "release@example.com",
                "password": "secret",
                "org_id": "org",
            }
        )

    assert seen == [
        ("GET", "/health"),
        ("POST", "/api/v1/auth/login"),
        ("POST", "/api/v1/ai/trial"),
        ("GET", "/api/v1/projects/"),
        ("POST", "/api/v1/projects/"),
    ]


def test_clears_only_projects_an_earlier_run_left_in_its_space():
    calls = []
    listed = [
        {"id": "p1", "org_id": "org", "name": "Release acceptance 0123abcd"},  # an earlier run's
        {"id": "p2", "org_id": "org", "name": "SSH e2e 0eb9f7"},  # someone else's: kept
        {"id": "p3", "org_id": "org", "name": "Release acceptance plans"},  # not our naming: kept
        {"id": "p4", "org_id": "other", "name": "Release acceptance 89abcdef"},  # other Space: kept
    ]

    def call(method, path, **kwargs):
        calls.append((method, path, kwargs.get("params")))
        return listed if path == "/projects/" else {"personal_agent": None}

    assert acceptance.clear_leftovers(call, "org") == 1
    assert calls == [
        ("GET", "/projects/", {"org_id": "org", "include_access_counts": "false"}),
        ("GET", "/projects/p1/agent-compute", None),
        ("DELETE", "/projects/p1", None),
    ]
