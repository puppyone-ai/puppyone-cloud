"""Unit tests for release acceptance using the cloud-computer Host proxy (step 17a item 5)."""

from __future__ import annotations

from src.infra.data_migrations.release import acceptance


class _FakeResponse:
    def __init__(self, status_code: int, payload: dict):
        self.status_code = status_code
        self.is_error = status_code >= 400
        self._payload = payload
        self.text = str(payload)

    def json(self):
        return self._payload


def test_release_acceptance_runs_turn_via_cloud_computer_host_proxy(monkeypatch):
    calls: list[tuple[str, str, dict]] = []
    project_id = "proj-accept-1"
    run_id = "host-run-accept-1"
    session_id = "host-sess-accept-1"
    written_nonce = {"value": ""}

    class FakeClient:
        def __init__(self, **_kwargs):
            self.headers: dict[str, str] = {}

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def request(self, method: str, path: str, **kwargs):
            calls.append((method, path, kwargs))
            if method == "POST" and path == "/api/v1/auth/login":
                return _FakeResponse(200, {"data": {"access_token": "tok-1"}})
            if method == "POST" and path == "/api/v1/ai/trial":
                return _FakeResponse(200, {"data": {}})
            if method == "POST" and path == "/api/v1/projects/":
                return _FakeResponse(200, {"data": {"id": project_id}})
            if method == "POST" and path == f"/api/v1/projects/{project_id}/access/surfaces/enable-target":
                return _FakeResponse(
                    200, {"data": [{"kind": "git_remote"}, {"kind": "cli"}]}
                )
            if method == "POST" and path == f"/api/v1/content/{project_id}/write":
                written_nonce["value"] = kwargs["json"]["content"]
                return _FakeResponse(200, {"data": {"commit_id": "abc123"}})
            if method == "GET" and path == f"/api/v1/content/{project_id}/cat":
                return _FakeResponse(200, {"data": {"content_text": written_nonce["value"]}})
            if method == "POST" and path == f"/api/v1/projects/{project_id}/host/turns":
                return _FakeResponse(
                    200,
                    {
                        "id": run_id,
                        "session_id": session_id,
                        "state": "running",
                        "tools": [],
                        "snapshot": {"text": ""},
                    },
                )
            if method == "GET" and path == f"/api/v1/projects/{project_id}/host/runs/{run_id}":
                return _FakeResponse(
                    200,
                    {
                        "id": run_id,
                        "session_id": session_id,
                        "state": "succeeded",
                        "tools": [],
                        "snapshot": {"text": "Found live-nonce-42 in release-check.md"},
                    },
                )
            if method == "GET" and path == f"/api/v1/projects/{project_id}/workbench":
                return _FakeResponse(
                    200, {"workspace": {"id": "wb-1", "generation": 1, "state": "running"}}
                )
            if method == "GET" and path == f"/api/v1/projects/{project_id}/agent-compute":
                return _FakeResponse(
                    200,
                    {
                        "personal_agent": {
                            "project_id": project_id,
                            "workbench_kind": "project_host",
                            "host_device_id": "aaaaaaaa-1111-4111-8111-111111111111",
                        }
                    },
                )
            if (
                method == "DELETE"
                and path == "/api/v1/hosts/devices/aaaaaaaa-1111-4111-8111-111111111111"
            ):
                return _FakeResponse(200, {"revoked": True})
            if method == "DELETE" and path == f"/api/v1/projects/{project_id}":
                return _FakeResponse(200, {"data": {"deleted": True}})
            raise AssertionError(f"unexpected release acceptance HTTP call: {method} {path}")

    monkeypatch.setattr(acceptance.httpx, "Client", FakeClient)
    monkeypatch.setattr(acceptance, "wait_api_ready", lambda _client: None)
    monkeypatch.setattr(acceptance, "clear_leftovers", lambda _call, _org: 0)
    monkeypatch.setattr(
        acceptance,
        "accept_workbench",
        lambda _call, _pid, _nonce: ({"id": "wb-1", "generation": 1}, "live-nonce-42"),
    )

    result = acceptance.accept(
        {
            "api_url": "https://api.example.test",
            "email": "release@example.test",
            "password": "secret",
            "org_id": "org-1",
        }
    )
    assert result["agent_reply"] is True
    assert result["agent_reads_live_edit"] is True
    assert any(p == f"/api/v1/projects/{project_id}/host/turns" for _, p, _ in calls)
    # The first turn waits server-side for a new computer's Host; the request outlives it.
    from src.platform.hosts.agent_client import DEFAULT_HOST_WAIT_SECONDS

    (turn,) = [k for m, p, k in calls if m == "POST" and p.endswith("/host/turns")]
    assert turn["timeout"] > DEFAULT_HOST_WAIT_SECONDS
    assert any(p == f"/api/v1/projects/{project_id}/host/runs/{run_id}" for _, p, _ in calls)
    assert not any("/agents/runs" in p for _, p, _ in calls)
