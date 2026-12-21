"""Sprites 2 provider contracts against local REST/exec peers; never allocates hosted VMs."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx
import pytest
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve

from src.config import settings
from src.platform.sandbox.errors import (
    WorkerDisconnected,
    WorkspaceDiskLost,
)
from src.platform.sandbox.integrations.sprites.capacity import CreateRateLimiter
from src.platform.sandbox.integrations.sprites.client import SpritesApiClient
from src.platform.sandbox.integrations.sprites.exec import SpritesExecClient
from src.platform.sandbox.integrations.sprites.naming import cluster_id_for_project, sprite_labels
from src.platform.sandbox.port import RuntimeConnection, resource_identity
from src.platform.sandbox.providers.sprites_v2 import SpritesV2Provider
from src.platform.sandbox.providers.sprites_v2.api import SpritesV2Api
from src.platform.sandbox.registry import runtime_provider
from src.platform.sandbox.store import InMemoryExecutionSessionStore
from src.platform.workspace.execution.workbench_host import WorkbenchChannel

TEST_IMAGE = "ghcr.io/puppyone-ai/puppyone-sandbox@sha256:" + "a" * 64


@pytest.fixture
def configured(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_V2_TOKEN", "fixture-token")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_VERSION", "2026-12-01")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", TEST_IMAGE)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE_AUTH", "")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_EGRESS_DEFAULT", "open")
    generation = str(uuid4())
    project_id = str(uuid4())
    wb_id = str(uuid4())
    return dict(
        id=wb_id,
        generation=generation,
        project_id=project_id,
        compute_epoch=1,
        workbench_kind="project_host",
        is_default=True,
        binding={"provider": "sprites", "profile": "base", "artifact": TEST_IMAGE},
        resource={
            "provider": "sprites",
            "resource_id": "pw-" + generation.replace("-", ""),
            "cluster": cluster_id_for_project(project_id),
            "project_id": project_id,
            "workbench_id": wb_id,
            "workbench_generation": generation,
            "workbench_kind": "project_host",
            "image_id": TEST_IMAGE,
            "allocation_pending": False,
            "sprites_id": "unique-id",
        },
    )


def host_for(row, *, workbench_kind="project_host", host_workbench_id=None, internet_access=False):
    row["resource"]["workbench_id"] = row["id"]
    row["resource"]["workbench_kind"] = workbench_kind
    if host_workbench_id:
        row["resource"]["host_workbench_id"] = host_workbench_id
    return SimpleNamespace(
        resource=row["resource"].copy(),
        artifact=row["binding"]["artifact"],
        project_id=row["project_id"],
        execution_id=row["generation"],
        workbench_kind=workbench_kind,
        host_workbench_id=host_workbench_id,
        internet_access=internet_access,
        allow_shared_network_internet=workbench_kind == "personal_agent",
        sandbox_features=("desktop", "screen_stream", "browser")
        if workbench_kind == "personal_agent"
        else (),
        workspace_mount_env={"PUPPYONE_WORKSPACE_MOUNT_MODE": "fly_host_export"}
        if host_workbench_id
        else {},
        machine_guest={"cpus": 2, "memory_mb": 2048},
        restore_point=None,
        connection=None,
        attached=False,
    )


def metadata(resource, *, status="running", workbench_kind="project_host"):
    return {
        "id": "unique-id",
        "name": resource["resource_id"],
        "status": status,
        "last_running_at": "2026-12-07T00:00:00Z",
        "labels": sprite_labels(resource, workbench_kind=workbench_kind),
    }


def make_provider(handler, *, execute_mock=None, connector=None):
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    api_client = SpritesApiClient("fixture-token", client=client, backoff_base=0.0)
    v2 = SpritesV2Api(api_client)
    exec_kwargs = {"api_version": "2026-12-01", "kill_session": v2.kill_exec_session}
    if connector is not None:
        exec_kwargs["connector"] = connector
    exec_client = SpritesExecClient("fixture-token", **exec_kwargs)
    if execute_mock is not None:
        exec_client.execute = execute_mock
    provider = SpritesV2Provider(
        api_client=api_client,
        v2=v2,
        exec_client=exec_client,
        rate_limiter=CreateRateLimiter(per_minute=600),
    )
    return provider, client, exec_client


def test_registry_selection_and_streams_capability(configured, monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites")
    provider = runtime_provider()
    assert provider.name == "sprites_v2"
    assert provider.capabilities.streams == frozenset({"screen", "screen_signal"})
    assert provider.artifact("unused") == TEST_IMAGE
    assert runtime_provider("sprites_v2").name == "sprites_v2"
    assert runtime_provider("e2b").name == "e2b"


@pytest.mark.asyncio
@pytest.mark.parametrize("preexisting", [False, True])
@pytest.mark.parametrize("suffix", ["", "--default"])
async def test_allocation_sets_policy_before_first_start_and_uses_no_sudo(
    configured, preexisting, suffix
):
    host = host_for(configured, workbench_kind="project_host")
    workspace_host = f"workspace--{host.resource['resource_id']}{suffix}.sprite.internal"
    host.resource["allocation_pending"] = True
    host.resource.pop("sprites_id")
    events: list[tuple[str, str]] = []
    created = preexisting
    started = False

    def api(request: httpx.Request):
        nonlocal created, started
        assert request.headers["Authorization"] == "Bearer fixture-token"
        assert request.headers["Sprites-Api-Version"] == "2026-12-01"
        events.append((request.method, request.url.path))
        if request.method == "POST" and request.url.path == "/v1/sprites":
            assert not created
            body = json.loads(request.content)
            assert body["name"] == host.resource["resource_id"]
            assert "cluster_id" not in body
            assert body["start"] is False
            assert body["services"]["puppyone-files"]["desired_state"] == "running"
            assert body["services"]["workspace"]["endpoint"] == {"port": 2222, "protocol": "tcp"}
            assert body["url_settings"] == {"auth": "sprite"}
            assert body["config"]["image_url"] == TEST_IMAGE
            assert body["config"]["max_cpus"] == 1
            assert body["config"]["max_ram_gb"] == 1.0
            assert body["config"]["ephemeral_disk"] is False
            created = True
            return httpx.Response(201, json=metadata(host.resource, status="cold"))
        if not created:
            return httpx.Response(404)
        if request.url.path.endswith("/policy/network"):
            assert not started, "Network policy must be applied before first /start"
            assert json.loads(request.content) == {"rules": [{"domain": "*", "action": "deny"}]}
            return httpx.Response(200, json={})
        if "/services/" in request.url.path:
            if request.method == "PUT":
                assert preexisting and any(p.endswith("/policy/network") for _, p in events)
                return httpx.Response(200, text='{"type":"complete"}\n')
            if request.url.path.endswith("/services/workspace"):
                address = f"tcp://{workspace_host}:2222"
                return httpx.Response(200, json={"data": {"internal_url": address}})
            return httpx.Response(200, json={"data": {"runtime": {"running": True}}})
        if request.url.path.endswith("/start"):
            started = True
            return httpx.Response(200, text='{"type":"started"}\n')
        if request.url.path.endswith("/keep-awake"):
            assert json.loads(request.content) == {"duration_ms": 300_000}
            return httpx.Response(200, json={"ok": True})
        return httpx.Response(
            200, json=metadata(host.resource, status="running" if started else "cold")
        )

    exec_mock = AsyncMock(return_value="")
    provider, client, _ = make_provider(api, execute_mock=exec_mock)
    async with client:
        await provider.resume(host)

    assert host.resource["sprites_id"] == "unique-id"
    assert host.resource["allocation_pending"] is False
    assert host.resource["workspace_host"] == workspace_host
    assert provider.host_export_endpoint(host.resource)["host_target"] == workspace_host
    assert events.count(("POST", "/v1/sprites")) == (0 if preexisting else 1)
    policy_idx = next(i for i, (_, p) in enumerate(events) if p.endswith("/policy/network"))
    start_idx = next(i for i, (_, p) in enumerate(events) if p.endswith("/start"))
    assert policy_idx < start_idx
    assert sum(method == "PUT" for method, _ in events) == (2 if preexisting else 0)
    assert any(p.endswith("/services/workspace") for _, p in events)
    assert any(p.endswith("/services/puppyone-files") for _, p in events)
    assert any(p.endswith("/keep-awake") for _, p in events)
    # Custom OCI image executes as root without sudo.
    ready_cmd = exec_mock.await_args.args[1]
    assert ready_cmd == ["python3", "/opt/puppyone-agent/sprites-control.py", "ready", TEST_IMAGE]


def test_workspace_export_rejects_an_unbound_cluster(configured):
    resource = configured["resource"]
    resource["workspace_host"] = f"workspace--{resource['resource_id']}--other.sprite.internal"
    with pytest.raises(ValueError, match="endpoint"):
        SpritesV2Provider.host_export_endpoint_for_resource(resource)


@pytest.mark.asyncio
async def test_invalid_image_fails_before_allocating(configured):
    host = host_for(configured)
    host.artifact = "ghcr.io/puppyone-ai/puppyone-sandbox:latest"
    host.resource["image_id"] = host.artifact
    calls = []
    provider, client, _ = make_provider(
        lambda r: (calls.append(r), httpx.Response(200, json={}))[1]
    )
    async with client:
        with pytest.raises(ValueError, match="digest-pinned OCI image"):
            await provider.allocate(host)
    assert calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("mutation", ["owner", "id", "name"])
async def test_substituted_resources_are_rejected_before_exec_or_delete(configured, mutation):
    host = host_for(configured)
    row = metadata(host.resource)
    if mutation == "owner":
        row["labels"] = []
    else:
        row[mutation] = "replacement"
    seen = []

    def api(request):
        seen.append(request.method)
        return httpx.Response(200, json=row)

    exec_mock = AsyncMock()
    provider, client, _ = make_provider(api, execute_mock=exec_mock)
    async with client:
        with pytest.raises(WorkerDisconnected, match="ownership"):
            await provider.cleanup(host.resource)
    assert seen == ["GET"]
    exec_mock.assert_not_awaited()


@pytest.mark.asyncio
async def test_file_attachment_does_not_wake_a_sleeping_sprite(configured):
    host = host_for(configured)
    exec_mock = AsyncMock()
    provider, client, _ = make_provider(
        lambda r: httpx.Response(200, json=metadata(host.resource, status="warm")),
        execute_mock=exec_mock,
    )
    async with client:
        with pytest.raises(WorkerDisconnected, match="lifecycle"):
            await provider.connect_task(host, host.resource, None)
    exec_mock.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["warm", "cold", "suspended", "running"])
async def test_resume_boots_from_files_only_for_warm_sprites(configured, state):
    host = host_for(configured)
    requests = []

    def api(request):
        if request.url.path.endswith("/start"):
            requests.append(json.loads(request.content) if request.content else {})
            return httpx.Response(200, text='{"type":"vm"}\n')
        if request.url.path.endswith("/services/puppyone-files"):
            return httpx.Response(200, json={"runtime": {"running": True}})
        if request.url.path.endswith(("/keep-awake", "/services/workspace")):
            return httpx.Response(200, json={})
        return httpx.Response(200, json=metadata(host.resource, status=state))

    provider, client, _ = make_provider(api, execute_mock=AsyncMock(return_value=""))
    async with client:
        await provider.resume(host)
    assert requests == ([] if state == "running" else [{"cold": True} if state == "warm" else {}])


@pytest.mark.asyncio
async def test_connection_retries_stale_metadata_without_waking(configured):
    host = host_for(configured)
    states = iter(["cold", "warm", "running"])
    exec_mock = AsyncMock(return_value="")
    provider, client, _ = make_provider(
        lambda r: httpx.Response(200, json=metadata(host.resource, status=next(states))),
        execute_mock=exec_mock,
    )
    async with client:
        conn = await provider.running_connection(host)
    assert conn.identity == resource_identity(host.resource)
    exec_mock.assert_awaited_once()
    assert exec_mock.await_args.args[1][-2:] == ["ready", TEST_IMAGE]


def test_connection_identity_includes_immutable_sprite_id_and_cluster(configured):
    resource = host_for(configured).resource
    connection = RuntimeConnection(resource_identity(resource))
    with pytest.raises(PermissionError):
        connection.validate({**resource, "sprites_id": "recreated"})
    with pytest.raises(PermissionError):
        connection.validate({**resource, "cluster": "p-different"})


@pytest.mark.asyncio
async def test_pause_stops_mount_service_releases_keep_awake_kills_execs_and_confirms_idle(
    configured,
):
    host = host_for(
        configured,
        workbench_kind="personal_agent",
        host_workbench_id=str(uuid4()),
    )
    calls: list[tuple[str, str]] = []
    inspections = 0

    def api(request: httpx.Request):
        nonlocal inspections
        calls.append((request.method, request.url.path))
        if request.url.path.endswith("/services/puppyone-mount/stop"):
            return httpx.Response(200, text='{"type":"stopped"}\n')
        if request.url.path.endswith("/keep-awake"):
            assert request.method == "DELETE"
            return httpx.Response(204)
        if request.url.path.endswith("/services/puppyone-files"):
            return httpx.Response(200, json={"runtime": {"running": True}})
        if request.url.path.endswith("/services/puppyone-files/stop"):
            return httpx.Response(200, text='{"type":"stopped"}\n')
        if request.url.path.endswith("/exec"):
            return httpx.Response(200, json={"sessions": [{"id": "watch-session"}]})
        if request.url.path.endswith("/watch-session/kill"):
            assert json.loads(request.content) == {"signal": "KILL"}
            return httpx.Response(200, text='{"type":"killed"}\n')
        if request.url.path.endswith("/stop"):
            return httpx.Response(200, text='{"type":"stopped"}\n')
        inspections += 1
        status = "running" if inspections == 1 else "warm"
        return httpx.Response(
            200, json=metadata(host.resource, status=status, workbench_kind="personal_agent")
        )

    provider, client, _ = make_provider(api)
    async with client:
        result = await provider.pause_resource(host)

    assert result.receipt(host.resource) == {"files_retained": True, "processes_retained": False}
    mount_stop_idx = next(i for i, (_, p) in enumerate(calls) if p.endswith("/puppyone-mount/stop"))
    keep_del_idx = next(
        i for i, (m, p) in enumerate(calls) if m == "DELETE" and p.endswith("/keep-awake")
    )
    stop_idx = next(
        i for i, (_, p) in enumerate(calls) if p.endswith(f"/{host.resource['resource_id']}/stop")
    )
    assert mount_stop_idx < keep_del_idx < stop_idx
    assert any(p.endswith("/watch-session/kill") for _, p in calls)
    assert all(not (m == "DELETE" and p.endswith(host.resource["resource_id"])) for m, p in calls)


@pytest.mark.asyncio
async def test_pause_rejects_stale_creation_snapshot_as_idle(configured):
    host = host_for(configured)
    observations = iter(
        [
            metadata(host.resource, status="running"),
            {**metadata(host.resource, status="cold"), "last_running_at": None},
            metadata(host.resource, status="warm"),
        ]
    )
    inspected = 0

    def api(request: httpx.Request):
        nonlocal inspected
        if request.url.path.endswith("/keep-awake"):
            return httpx.Response(204)
        if request.url.path.endswith("/services/puppyone-files"):
            return httpx.Response(200, json={"runtime": {"running": False}})
        if request.url.path.endswith("/exec"):
            return httpx.Response(200, json={"sessions": []})
        if request.url.path.endswith("/stop"):
            return httpx.Response(200, text='{"type":"stopped"}\n')
        inspected += 1
        return httpx.Response(200, json=next(observations))

    provider, client, _ = make_provider(api)
    async with client:
        await provider.pause_resource(host)
    assert inspected == 3


@pytest.mark.asyncio
async def test_real_websocket_streams_framed_files_without_sudo(configured):
    row = configured
    seen, saved = [], {}

    async def server(socket):
        query = parse_qs(urlsplit(socket.request.path).query)
        assert query["cmd"] == ["node", "/opt/puppyone-agent/workbench-file-client.mjs"]
        assert "env" not in query
        assert socket.request.headers["Authorization"] == "Bearer fixture-token"
        assert socket.request.headers["Sprites-Api-Version"] == "2026-12-01"
        await socket.send(json.dumps({"type": "session_info", "session_id": "17", "tty": False}))
        buffer, sequence = b"", 0
        async for message in socket:
            if message == b"\x04":
                await socket.send(b"\x03\x00")
                return
            assert message[0] == 0
            buffer += message[1:]
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                frame = json.loads(line)
                seen.append(frame["action"])
                if frame["action"] == "hello":
                    result = {
                        **frame["value"],
                        "boot_id": str(uuid4()),
                        "service_id": str(uuid4()),
                        "runtime": {
                            "runtime_protocol": 1,
                            "file_protocol": 1,
                            "build_id": "a" * 64,
                            "capabilities": ["workspace_lifecycle", "native_files", "file_watch"],
                        },
                    }
                elif frame["value"]["action"] == "write":
                    saved[frame["value"]["path"]] = frame["value"]["content"]
                    result = {"saved": True}
                else:
                    result = {"content": saved[frame["value"]["path"]]}
                sequence += 1
                encoded = (
                    json.dumps(
                        {
                            "sequence": sequence,
                            "type": "control_result",
                            "id": frame["id"],
                            "result": result,
                        },
                        ensure_ascii=False,
                    )
                    + "\n"
                ).encode()
                for byte in encoded:
                    await socket.send(b"\x01" + bytes([byte]))

    async with serve(server, "127.0.0.1", 0) as listener:
        port = listener.sockets[0].getsockname()[1]

        async def connector(url, **options):
            parsed = urlsplit(url)
            return await connect(f"ws://127.0.0.1:{port}{parsed.path}?{parsed.query}", **options)

        provider, client, _ = make_provider(
            lambda r: httpx.Response(200, json={}), connector=connector
        )
        async with client:
            host = WorkbenchChannel(row, purpose="files", store=InMemoryExecutionSessionStore())
            host.runtime = provider
            try:
                await host.connect(RuntimeConnection(resource_identity(host.resource)))
                await host.control(
                    "files", {"action": "write", "path": "draft.md", "content": "实时修改"}
                )
                assert await host.control("files", {"action": "read", "path": "draft.md"}) == {
                    "content": "实时修改"
                }
                assert seen == ["hello", "files", "files"]
            finally:
                await host.close()


@pytest.mark.asyncio
async def test_destroy_revokes_grants_and_deletes_only_owned_sprite(configured):
    host = host_for(configured)
    host.resource["host_export"] = {"grant_id": "ws-" + "a" * 24}
    seen = []

    def api(request: httpx.Request):
        seen.append((request.method, request.url.path))
        if request.method == "GET" and request.url.path.endswith("/service-grants"):
            return httpx.Response(200, json=[{"id": "ws-" + "b" * 24, "service_name": "workspace"}])
        if request.method == "GET":
            return httpx.Response(200, json=metadata(host.resource))
        return httpx.Response(204)

    provider, client, _ = make_provider(api)
    async with client:
        await provider.destroy_workspace(host.resource)
    assert ("DELETE", "/v1/service-grants/workspace/ws-" + "a" * 24) in seen
    assert ("DELETE", "/v1/service-grants/workspace/ws-" + "b" * 24) in seen
    assert ("DELETE", f"/v1/sprites/{host.resource['resource_id']}") in seen


@pytest.mark.asyncio
async def test_missing_sprite_raises_workspace_disk_lost(configured):
    provider, client, _ = make_provider(lambda r: httpx.Response(200, json={}))
    async with client:
        with pytest.raises(WorkspaceDiskLost):
            await provider.recreate(host_for(configured))


@pytest.mark.asyncio
async def test_find_orphan_sprites_scopes_strictly_to_environment_and_owner_labels(
    configured, monkeypatch
):
    monkeypatch.setattr(settings, "APP_ENV", "staging")
    known = {"pw-" + "1" * 32}

    def api(request: httpx.Request):
        return httpx.Response(
            200,
            json={
                "sprites": [
                    {
                        "name": "pw-" + "1" * 32,
                        "backend": "sprites_2",
                        "labels": ["puppyone", "env-staging", "puppyone-workbench"],
                    },
                    {
                        "name": "pw-" + "2" * 32,
                        "backend": "sprites_2",
                        "labels": ["puppyone", "env-staging", "puppyone-workbench"],
                    },
                    {
                        "name": "pw-" + "3" * 32,
                        "backend": "sprites_2",
                        "labels": ["puppyone", "env-production", "puppyone-workbench"],
                    },
                    {
                        "name": "pw-" + "4" * 32,
                        "backend": "sprites_1",
                        "labels": ["puppyone", "env-staging", "puppyone-workbench"],
                    },
                    {
                        "name": "pw-" + "5" * 32,
                        "labels": ["puppyone", "env-staging", "puppyone-workbench"],
                    },
                    {
                        "name": "unrelated",
                        "labels": ["env-staging"],
                    },
                ]
            },
        )

    provider, client, _ = make_provider(api)
    async with client:
        orphans = await provider.find_orphan_sprites(known)
    assert [item["name"] for item in orphans] == ["pw-" + "2" * 32]


@pytest.mark.asyncio
@pytest.mark.parametrize("backend", ["sprites_1", None])
async def test_orphan_removal_rechecks_generation(configured, monkeypatch, backend):
    monkeypatch.setattr(settings, "APP_ENV", "staging")
    name = "pw-" + "6" * 32

    def api(request):
        assert request.method == "GET"
        return httpx.Response(
            200,
            json={
                "id": "another-generation",
                "name": name,
                "backend": backend,
                "labels": ["puppyone", "env-staging", "puppyone-workbench"],
            },
        )

    provider, client, _ = make_provider(api)
    async with client:
        with pytest.raises(PermissionError):
            await provider.destroy_resource(name)
