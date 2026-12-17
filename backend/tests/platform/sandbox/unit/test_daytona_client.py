import json

import httpx
import pytest

from src.platform.sandbox.providers.daytona.client import DaytonaClient, DaytonaError


def _client(handler):
    return DaytonaClient(api_key="test-placeholder", transport=httpx.MockTransport(handler))


def test_probe_is_read_only_and_returns_only_windows_regions_and_snapshot_states():
    paths = []

    def handle(request):
        assert request.method == "GET"
        assert request.url == "https://app.daytona.io" + request.url.path
        assert request.headers["Authorization"] == "Bearer test-placeholder"
        assert request.extensions["timeout"] == {"connect": 5, "read": 20, "write": 20, "pool": 20}
        paths.append(request.url.path)
        match request.url.path:
            case "/api/api-keys/current":
                return httpx.Response(200, json={"organizationId": "org-1", "value": "private"})
            case "/api/organizations/org-1/available-sandbox-classes":
                return httpx.Response(
                    200,
                    json=[
                        {"sandboxClass": "windows", "regionId": "us"},
                        {"sandboxClass": "linux-vm", "regionId": "eu"},
                    ],
                )
            case "/api/snapshots/windows-small":
                return httpx.Response(
                    200,
                    json={
                        "name": "windows-small",
                        "state": "active",
                        "sandboxClass": "windows",
                        "errorReason": "private",
                    },
                )
            case "/api/snapshots/windows-medium":
                return httpx.Response(404)
            case "/api/snapshots/windows-large":
                return httpx.Response(200, json={"name": "windows-large", "state": "inactive"})
            case _:
                pytest.fail("Unexpected endpoint")

    with _client(handle) as client:
        assert client.probe_windows() == {
            "windows_regions": ["us"],
            "snapshots": {
                "windows-small": "active",
                "windows-medium": "not_found",
                "windows-large": "inactive",
            },
        }
    assert len(paths) == 5


def test_probe_does_not_conflate_denied_snapshot_with_missing():
    replies = iter(
        [
            httpx.Response(200, json={"organizationId": "org"}),
            httpx.Response(200, json=[]),
            httpx.Response(403),
        ]
    )
    with _client(lambda _: next(replies)) as client, pytest.raises(DaytonaError) as err:
        client.probe_windows()
    assert err.value.status_code == 403


def test_windows_lifecycle_reports_transitional_states_without_exposing_env():
    calls = []
    states = iter(["creating", "started", "pausing", "resuming", "stopping", "destroying"])

    def handle(request):
        calls.append((request.method, request.url.path))
        if len(calls) == 1:
            assert json.loads(request.content) == {
                "name": "trial-1",
                "snapshot": "windows-small",
                "target": "us",
                "public": False,
                "ttlMinutes": 45,
            }
        else:
            assert not request.content
        return httpx.Response(
            200,
            json={
                "id": "vm",
                "state": next(states),
                "sandboxClass": "windows",
                "env": {"PRIVATE": "hidden"},
            },
        )

    with _client(handle) as client:
        assert client.create_windows(
            name="trial-1", snapshot="windows-small", target="us", ttl_minutes=45
        ) == {"id": "vm", "state": "creating"}
        assert client.get("vm")["state"] == "started"
        assert client.pause("vm")["state"] == "pausing"
        assert client.resume("vm")["state"] == "resuming"
        assert client.stop("vm")["state"] == "stopping"
        assert client.delete("vm")["state"] == "destroying"
    assert calls == [
        ("POST", "/api/sandbox"),
        ("GET", "/api/sandbox/vm"),
        ("POST", "/api/sandbox/vm/pause"),
        ("POST", "/api/sandbox/vm/start"),
        ("POST", "/api/sandbox/vm/stop"),
        ("DELETE", "/api/sandbox/vm"),
    ]


@pytest.mark.parametrize("key", [None, "", " ", "bad\r\nheader", "not ascii→"])
def test_invalid_credentials(key):
    with pytest.raises(ValueError):
        DaytonaClient(api_key=key)


def test_rejects_unsafe_paths_and_unbounded_or_non_windows_creation_before_request():
    with _client(lambda _: pytest.fail("Unexpected request")) as client:
        for invalid in ("", "..", "../other", "vm?x", "https://other", "%2f"):
            with pytest.raises(ValueError):
                client.delete(invalid)
        for ttl, snapshot in [(0, "windows-small"), (True, "windows-small"), (10, "ubuntu")]:
            with pytest.raises(ValueError):
                client.create_windows(name="trial", snapshot=snapshot, target="us", ttl_minutes=ttl)


@pytest.mark.parametrize("status", [307, 401, 404, 409, 429, 503, None])
def test_no_redirects_retries_or_secret_leaks(status):
    calls = []

    def handle(request):
        calls.append(request.url)
        if status is None:
            raise httpx.ReadTimeout("test-placeholder")
        return httpx.Response(
            status, text="private", headers={"Location": "https://other.invalid/"}
        )

    with _client(handle) as client, pytest.raises(DaytonaError) as err:
        client.create_windows(name="trial", snapshot="windows-medium", target="us", ttl_minutes=15)
    assert len(calls) == 1
    assert err.value.status_code == status
    assert "private" not in str(err.value)
    assert "test-placeholder" not in str(err.value)


@pytest.mark.parametrize(
    "raw",
    [
        b"private",
        b"[]",
        b"{}",
        b'{"id":"../a"}',
        b'{"id":"vm","sandboxClass":"container"}',
        b"x" * 1048577,
    ],
    ids=["non-json", "array", "missing-id", "bad-id", "wrong-class", "oversize"],
)
def test_rejects_malformed_response(raw):
    with _client(lambda _: httpx.Response(200, content=raw)) as client, pytest.raises(DaytonaError):
        client.get("vm")


def test_a_created_non_windows_sandbox_is_reported_with_its_id_so_it_can_be_deleted():
    def handle(request):
        return httpx.Response(
            200, json={"id": "abc-123", "state": "started", "sandboxClass": "linux"}
        )

    with _client(handle) as client, pytest.raises(DaytonaError) as caught:
        client.create_windows(
            name="po-test", snapshot="windows-medium", target="us-west-4", ttl_minutes=10
        )
    assert caught.value.sandbox_id == "abc-123"
    assert "abc-123" not in str(caught.value)
