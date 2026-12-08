"""Unit tests for the Sprites v1/v2 generation router, Sprites 1.0 single-host
workspace routing, on-demand Desktop installation, and three-generation coexistence.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import httpx
import pytest

from src.config import Settings, settings
from src.platform.agent_compute.exec_bridge import PersonalAgentExecBridge
from src.platform.sandbox import (
    is_sprites_v1_binding,
    uses_sprites_v1_single_host,
)
from src.platform.sandbox.errors import WorkerDisconnected
from src.platform.sandbox.providers.sprites.api.client import SpritesApiClient
from src.platform.sandbox.providers.sprites.api.exec import SpritesExecClient
from src.platform.sandbox.providers.sprites.api.v1 import SpritesV1Api
from src.platform.sandbox.providers.sprites.api.v2 import SpritesV2Api
from src.platform.sandbox.providers.sprites.capacity import CreateRateLimiter
from src.platform.sandbox.providers.sprites.naming import sprite_labels
from src.platform.sandbox.providers.sprites.provider import SpritesRuntimeProvider
from src.platform.workspace.errors import WorkspaceError
from src.platform.workspace.lifecycle import new_binding
from src.platform.workspace.screen import ScreenTickets, WorkspaceScreen
from src.platform.workspace.screen.session import _DESKTOP_INSTALL_TASKS
from src.platform.workspace.service import WorkbenchAdmission, WorkbenchService

V2_IMAGE = "ghcr.io/puppyone-ai/puppyone-sandbox@sha256:" + "a" * 64


@pytest.fixture
def v1_bundle(tmp_path, monkeypatch):
    payload = b"fixture-sprites-v1-bundle-bytes"
    digest = hashlib.sha256(payload).hexdigest()
    bundle_file = tmp_path / "worker.tar.gz"
    bundle_file.write_bytes(payload)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites")
    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "fly")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v1")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_TOKEN", "fixture-v1-token")
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_BUNDLE", str(bundle_file))
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_SHA256", digest)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_IMAGE", V2_IMAGE)
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_EGRESS_DEFAULT", "open")
    return bundle_file, digest, f"sha256:{digest}"


def _v1_host(artifact: str, *, internet_access: bool = False):
    generation = str(uuid4())
    project_id = str(uuid4())
    wb_id = str(uuid4())
    resource = {
        "provider": "sprites",
        "api_version": "v1",
        "resource_id": "pw-" + generation.replace("-", ""),
        "project_id": project_id,
        "workbench_id": wb_id,
        "workbench_generation": generation,
        "workbench_kind": "project_host",
        "image_id": artifact,
        "allocation_pending": True,
    }
    return SimpleNamespace(
        resource=resource,
        artifact=artifact,
        project_id=project_id,
        execution_id=generation,
        workbench_kind="project_host",
        host_workbench_id=None,
        internet_access=internet_access,
        allow_shared_network_internet=True,
        sandbox_features=("desktop", "screen_stream", "browser"),
        workspace_mount_env={"PUPPYONE_PERSIST_HOME": "1", "PUPPYONE_SPRITES_API_VERSION": "v1"},
        machine_guest={"cpus": 2, "memory_mb": 2048},
        restore_point=None,
        connection=None,
        attached=False,
        attached_control_command=lambda: ["/usr/local/bin/node", "/opt/puppyone-agent/workbench-lifecycle.mjs"],
    )


def _v1_metadata(resource: dict, *, status: str = "running"):
    return {
        "id": "sprite-v1-id",
        "name": resource["resource_id"],
        "backend": "sprites_1",
        "status": status,
        "last_running_at": "2026-12-07T00:00:00Z",
        "labels": sprite_labels(resource, workbench_kind=resource.get("workbench_kind", "project_host")),
    }


def _make_routed_provider(v1_handler, v2_handler=None, *, v1_exec_mock=None, v2_exec_mock=None):
    v1_http = httpx.AsyncClient(transport=httpx.MockTransport(v1_handler))
    v1_client = SpritesApiClient("fixture-v1-token", api_version="", client=v1_http, backoff_base=0.0)
    v1_api = SpritesV1Api(v1_client)
    v1_exec = SpritesExecClient("fixture-v1-token", api_version="", kill_session=v1_api.kill_exec_session)
    if v1_exec_mock is not None:
        v1_exec.execute = v1_exec_mock

    v2_http = httpx.AsyncClient(
        transport=httpx.MockTransport(v2_handler or (lambda r: httpx.Response(500, text="v2 unused")))
    )
    v2_client = SpritesApiClient("fixture-v1-token", api_version="2026-12-01", client=v2_http, backoff_base=0.0)
    v2_api = SpritesV2Api(v2_client)
    v2_exec = SpritesExecClient("fixture-v1-token", api_version="2026-12-01", kill_session=v2_api.kill_exec_session)
    if v2_exec_mock is not None:
        v2_exec.execute = v2_exec_mock

    provider = SpritesRuntimeProvider(
        api_client=v2_client,
        v2=v2_api,
        v1=v1_api,
        exec_client=v2_exec,
        v1_exec_client=v1_exec,
        rate_limiter=CreateRateLimiter(per_minute=600),
    )
    return provider, v1_http, v2_http, v1_exec, v2_exec


def test_hosted_config_validates_sprites_v1_bundle_and_rejects_v1_host_export():
    base = dict(
        APP_ENV="production",
        SANDBOX_TYPE="e2b",
        E2B_API_KEY="",
        SANDBOX_REAPER_ENABLED=True,
        CLOUD_AGENT_SANDBOX_PROVIDER="sprites",
        CLOUD_AGENT_SPRITES_API_MODE="v1",
        CLOUD_AGENT_SPRITES_TOKEN="fixture-token",
    )
    bad = Settings.model_construct(**base, CLOUD_AGENT_SPRITES_BUNDLE="", CLOUD_AGENT_SPRITES_SHA256="")
    with pytest.raises(ValueError, match="Sprites v1 requires"):
        bad.enforce_hosted_sandbox_safety()

    good = Settings.model_construct(
        **base,
        CLOUD_AGENT_SPRITES_BUNDLE="/opt/runtime/worker.tar.gz",
        CLOUD_AGENT_SPRITES_SHA256="b" * 64,
        CLOUD_AGENT_COLLAB_MODE="shared_machine",
    )
    assert good.enforce_hosted_sandbox_safety() is good
    assert good.enforce_agent_collaboration_safety() is good

    invalid_collab = Settings.model_construct(
        **base,
        CLOUD_AGENT_SPRITES_BUNDLE="/opt/runtime/worker.tar.gz",
        CLOUD_AGENT_SPRITES_SHA256="b" * 64,
        CLOUD_AGENT_COLLAB_MODE="fly_host_export",
    )
    with pytest.raises(ValueError, match="requires Sprites v2"):
        invalid_collab.enforce_agent_collaboration_safety()


@pytest.mark.asyncio
async def test_sprites_v1_allocate_start_renew_pause_and_cleanup_omit_beta_header(v1_bundle, monkeypatch):
    _, _, artifact = v1_bundle
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_EGRESS_DEFAULT", "standard")
    host = _v1_host(artifact)
    events: list[tuple[str, str]] = []
    policy_history: list[list[dict]] = []
    created = False
    paused = False

    def v1_handler(request: httpx.Request):
        nonlocal created, paused
        assert request.headers["Authorization"] == "Bearer fixture-v1-token"
        assert "Sprites-Api-Beta" not in request.headers
        events.append((request.method, request.url.path))
        if request.method == "GET" and request.url.path == "/v1/sprites":
            return httpx.Response(200, json={"sprites": []})
        if request.method == "POST" and request.url.path == "/v1/sprites":
            body = json.loads(request.content)
            assert set(body) <= {"name", "labels", "url_settings"}
            assert "config" not in body and "cluster_id" not in body
            created = True
            return httpx.Response(201, json=_v1_metadata(host.resource, status="running"))
        if not created:
            return httpx.Response(404)
        if request.url.path.endswith("/policy/network"):
            policy_history.append(json.loads(request.content)["rules"])
            return httpx.Response(204)
        if request.method == "PUT" and request.url.path.endswith("/services/puppyone-files"):
            body = json.loads(request.content)
            assert body["cmd"] == "sudo"
            assert body["args"][:3] == ["-n", "--", "/usr/bin/env"]
            assert "PUPPYONE_PERSIST_HOME=1" in body["args"]
            assert "PUPPYONE_SPRITES_API_VERSION=v1" in body["args"]
            assert "PUPPYONE_TASK_INTERNET=open" in body["args"]
            assert body["args"][-2:] == ["/usr/local/bin/node", "/opt/puppyone-agent/sprites-init.mjs"]
            assert body["env"]["PUPPYONE_PERSIST_HOME"] == "1"
            assert body["env"]["PUPPYONE_SPRITES_API_VERSION"] == "v1"
            assert request.url.params.get("duration") == "1s"
            return httpx.Response(200, text='{"type":"complete"}\n')
        if request.method == "GET" and request.url.path.endswith("/services/puppyone-files"):
            return httpx.Response(200, json={"state": {"status": "running"}})
        if request.method == "POST" and request.url.path.endswith("/services/puppyone-files/stop"):
            paused = True
            return httpx.Response(200, text='{"type":"stopped"}\n')
        if request.method == "GET" and request.url.path.endswith("/exec"):
            return httpx.Response(200, json={"sessions": [{"id": "sess-1"}]})
        if request.method == "POST" and request.url.path.endswith("/exec/sess-1/kill"):
            return httpx.Response(200, text='{"type":"killed"}\n')
        if request.method == "DELETE" and request.url.path == f"/v1/sprites/{host.resource['resource_id']}":
            return httpx.Response(204)
        return httpx.Response(200, json=_v1_metadata(host.resource, status="warm" if paused else "running"))

    async def fake_v1_exec(name, argv, **kwargs):
        if "/opt/puppyone-agent/layers/run.mjs" in argv:
            if "status" in argv:
                return json.dumps(
                    {
                        "layers": {
                            "system-base": {"available": 1, "installed": 1, "state": "ready"},
                            "computer-use": {"available": 1, "installed": 1, "state": "ready"},
                            "desktop": {"available": 1, "installed": None, "state": "not_installed"},
                        },
                        "plan": {},
                        "plan_written_at": "2026-12-08T10:00:00Z",
                    }
                )
            return ""
        return ""

    exec_mock = AsyncMock(side_effect=fake_v1_exec)
    provider, v1_http, v2_http, _, _ = _make_routed_provider(v1_handler, v1_exec_mock=exec_mock)
    async with v1_http, v2_http:
        await provider.preflight(artifact)
        await provider.allocate(host)
        assert host.resource["api_version"] == "v1"
        assert host.resource["allocation_pending"] is False
        assert host.resource["sprites_id"] == "sprite-v1-id"
        assert host.resource["provisioning"] == "layers"
        assert host.resource["layers"]["system-base"] == {"version": 1, "state": "ready"}
        assert host.resource["layers"]["computer-use"] == {"version": 1, "state": "ready"}
        # Create-time layers switched policy to Ubuntu domains then restored standard (no dl.google.com at create).
        assert len(policy_history) == 2
        assert any(r.get("domain") == "archive.ubuntu.com" for r in policy_history[0])
        assert not any(r.get("domain") == "dl.google.com" for r in policy_history[0])
        assert not any(r.get("domain") == "archive.ubuntu.com" for r in policy_history[1])
        # Bootstrap, plan write, create-layer ensure, status read, and hold all ran via sudo -n --.
        cmds = [call.args[1] for call in exec_mock.await_args_list]
        assert cmds[0][:4] == ["sudo", "-n", "--", "python3"]
        assert cmds[1] == ["sudo", "-n", "--", "/usr/local/bin/node", "/opt/puppyone-agent/layers/run.mjs", "plan", "--write"]
        assert cmds[2] == ["sudo", "-n", "--", "/usr/local/bin/node", "/opt/puppyone-agent/layers/run.mjs", "ensure", "system-base", "computer-use"]
        assert cmds[3] == ["sudo", "-n", "--", "/usr/local/bin/node", "/opt/puppyone-agent/layers/run.mjs", "status"]
        assert cmds[4] == ["sudo", "-n", "--", "python3", "/opt/puppyone-agent/sprites-control.py", "hold", artifact]

        # Resume on a layered Sprite reconciles create layers and updates resource.layers.
        await provider.resume(host)
        assert any(
            call.args[1][-2:] == ["layers/run.mjs", "status"]
            or call.args[1][-2:] == ["/opt/puppyone-agent/layers/run.mjs", "status"]
            for call in exec_mock.await_args_list[5:]
        )

        await provider.renew(host)
        assert exec_mock.await_args.args[1][-2:] == ["hold", artifact]

        transition = await provider.pause_resource(host)
        assert transition.files_retained is True
        assert transition.processes_retained is False
        assert any(p.endswith("/exec/sess-1/kill") for _, p in events)

        await provider.cleanup(host.resource)
        assert ("DELETE", f"/v1/sprites/{host.resource['resource_id']}") in events


@pytest.mark.asyncio
async def test_sprites_v1_lazy_desktop_install_is_idempotent_and_runs_before_screen_stream(v1_bundle, monkeypatch):
    _, _, artifact = v1_bundle
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_EGRESS_DEFAULT", "standard")
    host = _v1_host(artifact)
    host.resource["allocation_pending"] = False
    host.resource["sprites_id"] = "sprite-v1-id"

    policy_updates: list[list[dict]] = []
    installed = False

    def v1_handler(request: httpx.Request):
        if request.url.path.endswith("/policy/network"):
            policy_updates.append(json.loads(request.content)["rules"])
            return httpx.Response(204)
        return httpx.Response(200, json=_v1_metadata(host.resource, status="running"))

    async def fake_exec(name, argv, **kwargs):
        nonlocal installed
        if "test" in argv and "/opt/puppyone-agent/.desktop-installed" in argv:
            if not installed:
                raise WorkerDisconnected("missing marker")
            return ""
        if "/opt/puppyone-agent/screen/install-runtime-v1.sh" in argv:
            assert argv[:3] == ["sudo", "-n", "--"]
            installed = True
            return "ok"
        return ""

    exec_mock = AsyncMock(side_effect=fake_exec)
    provider, v1_http, v2_http, v1_exec, _ = _make_routed_provider(v1_handler, v1_exec_mock=exec_mock)
    fake_channel = SimpleNamespace(as_runtime_stream=lambda: SimpleNamespace(close=AsyncMock()))
    v1_exec.open_bytes = AsyncMock(return_value=fake_channel)

    async with v1_http, v2_http:
        # First screen stream triggers one-time Desktop install + policy restore + sudo stream.
        await provider.open_stream(host, "screen")
        assert installed is True
        assert len(policy_updates) == 2
        assert any(r.get("domain") == "dl.google.com" for r in policy_updates[0])
        assert not any(r.get("domain") == "dl.google.com" for r in policy_updates[1])
        open_cmd = v1_exec.open_bytes.await_args.args[1]
        assert open_cmd[:3] == ["sudo", "-n", "--"]

        # Second screen stream hits marker fast-path (no reinstall, no policy flip).
        await provider.open_stream(host, "screen_signal")
        assert len(policy_updates) == 2
        install_calls = [
            call for call in exec_mock.await_args_list
            if "/opt/puppyone-agent/screen/install-runtime-v1.sh" in call.args[1]
        ]
        assert len(install_calls) == 1


def test_three_generation_coexistence_bindings_and_single_host_predicates(v1_bundle, monkeypatch):
    _, _, v1_artifact = v1_bundle
    v1_prov = SimpleNamespace(name="sprites", artifact=Mock(return_value=v1_artifact))
    fly_prov = SimpleNamespace(name="fly", artifact=Mock(return_value="registry.fly.io/app@sha256:" + "c" * 64))
    def providers(name):
        return {"sprites": v1_prov, "fly": fly_prov}[name]

    # New Project Host on Sprites v1 pins desktop profile + api_version=v1 + catalog metadata.
    from src.platform.sandbox import get_catalog

    v1_host_binding = new_binding(
        v1_prov,
        {"is_default": True, "workbench_kind": "project_host"},
        providers=providers,
    )
    assert v1_host_binding == {
        "provider": "sprites",
        "profile": "desktop",
        "artifact": v1_artifact,
        "platform": "linux",
        "os_version": "ubuntu-26.04",
        "arch": "x86_64",
        "offering": "sprites/ubuntu-26.04/x86_64",
        "catalog_version": get_catalog().catalog_version,
        "api_version": "v1",
    }
    v1_host_row = {
        "id": str(uuid4()),
        "is_default": True,
        "state": "running",
        "binding": v1_host_binding,
        "resource": {"provider": "sprites", "api_version": "v1"},
    }
    fly_host_row = {
        "id": str(uuid4()),
        "is_default": True,
        "state": "running",
        "binding": {"provider": "fly", "profile": "base", "artifact": "registry.fly.io/app@sha256:" + "c" * 64},
        "resource": {"provider": "fly"},
    }
    v2_host_row = {
        "id": str(uuid4()),
        "is_default": True,
        "state": "running",
        "binding": {"provider": "sprites", "profile": "base", "artifact": V2_IMAGE},
        "resource": {"provider": "sprites", "api_version": "v2"},
    }

    assert is_sprites_v1_binding(v1_host_binding) is True
    assert uses_sprites_v1_single_host(v1_host_row) is True
    assert uses_sprites_v1_single_host(fly_host_row) is False
    assert uses_sprites_v1_single_host(v2_host_row) is False

    # After upgrading deployment to Sprites 2, existing v1 Projects stay pinned on v1 single-host,
    # while brand-new unbound Projects switch immediately to v2 dual-VM!
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_API_MODE", "v2")
    assert uses_sprites_v1_single_host(v1_host_row) is True
    assert uses_sprites_v1_single_host({"state": "retired", "binding": None}) is False


@pytest.mark.asyncio
async def test_workspace_service_exec_and_screen_route_sprites_v1_onto_single_host(v1_bundle):
    _, _, v1_artifact = v1_bundle
    host_id = str(uuid4())
    generation = str(uuid4())
    project_id = "proj-v1"
    host_row = {
        "id": host_id,
        "user_id": "owner-1",
        "project_id": project_id,
        "name": "Workspace",
        "target_ref": "refs/heads/workspace",
        "is_default": True,
        "workbench_kind": "project_host",
        "agent_registration_id": None,
        "owner_deleted_at": None,
        "state": "running",
        "generation": generation,
        "compute_epoch": 1,
        "binding": {
            "provider": "sprites",
            "profile": "desktop",
            "artifact": v1_artifact,
            "api_version": "v1",
        },
        "resource": {
            "provider": "sprites",
            "api_version": "v1",
            "resource_id": "pw-" + generation.replace("-", ""),
            "allocation_pending": False,
        },
        "sandbox_settings": {},
    }

    personal_agent_called = False

    def fail_personal_agent(*args, **kwargs):
        nonlocal personal_agent_called
        personal_agent_called = True
        raise AssertionError("Sprites v1 single-host must never provision a second Personal Agent VM")

    repo = SimpleNamespace(
        context=lambda user, project: {"workbench": host_row, "facts": {}, "revision": {"v": 1}},
        default=lambda user, project, rev: host_row,
        get=lambda wid: host_row if wid == host_id else None,
        personal_agent=fail_personal_agent,
        personal_agent_get=fail_personal_agent,
        activity=lambda *a, **kw: None,
        project_collab_mode=lambda project: "shared_machine",
        set_sandbox_settings=lambda row, merged, rev, **kw: {**row, "sandbox_settings": merged},
    )
    auth = SimpleNamespace(authorize_facts=lambda *a, **kw: SimpleNamespace(org_id="org-1"))

    # 1. WorkbenchAdmission routes Chat runs directly onto the v1 Project Host Sprite.
    admission = WorkbenchAdmission(repository=repo, authorization=auth)
    ctx_member = SimpleNamespace(user_id="member-2", project_id=project_id, policy={"revision": {"v": 1}})
    assert admission.admit(ctx_member)["id"] == host_id
    assert admission.admit(ctx_member, host_id)["id"] == host_id

    # 2. WorkbenchService personal_agent_status / open_personal_agent / set_sandbox_settings reuse host_row.
    service = WorkbenchService(
        transport=SimpleNamespace(),
        filesystem=SimpleNamespace(),
        billing=SimpleNamespace(),
        repository=repo,
        authorization=auth,
    )
    assert service.personal_agent_status("member-2", project_id)["id"] == host_id
    opened = await service.open_personal_agent("member-2", project_id)
    assert opened["id"] == host_id
    with pytest.raises(WorkspaceError) as iso_err:
        await service.set_sandbox_settings("owner-1", project_id, {"isolated_agent_sandboxes": True})
    assert iso_err.value.status_code == 409
    assert iso_err.value.detail["code"] == "agent_collaboration_mode_requires_sprites_v2"

    # 3. PersonalAgentExecBridge admits the v1 Host Sprite directly.
    bridge = PersonalAgentExecBridge(service)
    admitted_row, _ = await bridge._admitted_row("member-2", project_id)
    assert admitted_row["id"] == host_id

    # 4. WorkspaceScreen admits the v1 Host Sprite and waits boundedly for on-demand Desktop install.
    install_gate = asyncio.Event()

    async def slow_install(host):
        await install_gate.wait()
        return True

    fake_runtime = SimpleNamespace(
        ensure_desktop_installed=AsyncMock(side_effect=slow_install),
        aclose=AsyncMock(),
    )
    service.channel_factory = lambda row: SimpleNamespace(runtime=fake_runtime, resource=row["resource"])
    service.desktop_entitled = AsyncMock(return_value=(True, "paid"))
    service.connection = AsyncMock(return_value=None)

    screen = WorkspaceScreen(
        service,
        tickets=ScreenTickets(secret="test-screen-secret-0123456789abcdef"),
        wake_wait_seconds=0.05,
        wake_poll_seconds=0.01,
    )
    _DESKTOP_INSTALL_TASKS.clear()
    try:
        # While slow Desktop install is running, session returns retryable 409 starting.
        with pytest.raises(WorkspaceError) as starting:
            await screen.session("member-2", project_id)
        assert starting.value.status_code == 409
        assert starting.value.detail["code"] == "workbench_not_running"
        assert starting.value.detail["retryable"] is True

        # Once background install finishes, next poll issues a live Screen ticket immediately.
        install_gate.set()
        await asyncio.sleep(0.05)
        issued = await screen.session("member-2", project_id)
        assert issued["ticket"]
        assert "vnc" in issued["transports"]
        redeemed_row, _ = await screen.admit(project_id, issued["ticket"])
        assert redeemed_row["id"] == host_id
    finally:
        _DESKTOP_INSTALL_TASKS.clear()

    assert personal_agent_called is False


@pytest.mark.asyncio
async def test_sprites_v1_ensure_npm_installed_runs_on_v1_and_skips_v2(v1_bundle):
    _, _, v1_artifact = v1_bundle
    v1_exec = SimpleNamespace(execute=AsyncMock(return_value=""), open_text=AsyncMock(), finish=AsyncMock())
    v2_exec = SimpleNamespace(execute=AsyncMock(return_value=""), open_text=AsyncMock(), finish=AsyncMock())
    v1_api = SimpleNamespace(client=SimpleNamespace(), close=AsyncMock())
    v2_api = SimpleNamespace(client=SimpleNamespace(), close=AsyncMock())
    provider = SpritesRuntimeProvider(
        v1=v1_api,
        v2=v2_api,
        v1_exec_client=v1_exec,
        exec_client=v2_exec,
    )

    v1_sprite = "pw-" + "a" * 32
    v2_sprite = "pw-" + "b" * 32
    v1_host = SimpleNamespace(
        artifact=v1_artifact,
        resource={"provider": "sprites", "api_version": "v1", "resource_id": v1_sprite},
    )
    v2_host = SimpleNamespace(
        artifact=V2_IMAGE,
        resource={"provider": "sprites", "api_version": "v2", "resource_id": v2_sprite},
    )

    assert await provider.ensure_npm_installed(v2_host) is False
    v2_exec.execute.assert_not_awaited()

    assert await provider.ensure_npm_installed(v1_host) is True
    v1_exec.execute.assert_awaited_once()
    call_args = v1_exec.execute.await_args
    assert call_args.args[0] == v1_sprite
    argv = call_args.args[1]
    assert argv[:4] == ["sudo", "-n", "--", "/bin/sh"]
    assert "/usr/local/bin/npm" in argv[5]
    assert "/.sprite/languages/node/nvm/versions/node/v*/bin" in argv[5]


@pytest.mark.asyncio
async def test_personal_agent_control_calls_ensure_npm_before_agent_install(v1_bundle, monkeypatch):
    _, _, v1_artifact = v1_bundle
    host_id = str(uuid4())
    generation = str(uuid4())
    host_row = {
        "id": host_id,
        "user_id": "owner-1",
        "project_id": "proj-npm",
        "is_default": True,
        "workbench_kind": "project_host",
        "agent_registration_id": None,
        "owner_deleted_at": None,
        "state": "running",
        "generation": generation,
        "binding": {
            "provider": "sprites",
            "profile": "desktop",
            "artifact": v1_artifact,
            "api_version": "v1",
        },
        "resource": {
            "provider": "sprites",
            "api_version": "v1",
            "resource_id": "pw-" + generation.replace("-", ""),
            "allocation_pending": False,
        },
    }
    call_order: list[str] = []

    class FakeChannel:
        def __init__(self, row, purpose="lifecycle"):
            self.row = row
            self.runtime = SimpleNamespace(
                ensure_npm_installed=AsyncMock(side_effect=lambda ch: call_order.append("ensure_npm"))
            )

        async def connect(self):
            call_order.append("connect")

        async def control(self, action, payload=None, **kw):
            call_order.append(f"control:{action}")
            if action == "capabilities":
                return {"agent_host": 1}
            return {"installed": True}

        async def close(self):
            call_order.append("close")

    monkeypatch.setattr("src.platform.workspace.service.WorkbenchChannel", FakeChannel)
    repo = SimpleNamespace(
        context=lambda user, project: {"workbench": host_row, "facts": {}, "revision": {"v": 1}},
        activity=lambda *a, **kw: None,
    )
    auth = SimpleNamespace(authorize_facts=lambda *a, **kw: SimpleNamespace(org_id="org-1"))
    service = WorkbenchService(
        transport=SimpleNamespace(),
        filesystem=SimpleNamespace(),
        billing=SimpleNamespace(),
        repository=repo,
        authorization=auth,
    )

    result = await service.personal_agent_control("owner-1", "proj-npm", "agent-install", {"agent_id": "codex"})
    assert result == {"installed": True}
    assert call_order == ["connect", "control:capabilities", "ensure_npm", "control:agent-install", "close"]


@pytest.mark.asyncio
async def test_layered_v1_desktop_routes_through_reconcile_and_shares_screen_task_table(v1_bundle, monkeypatch):
    from src.platform.sandbox.port import resource_identity
    from src.platform.sandbox.provisioning import BACKGROUND_TASKS, clear_background_tasks

    _, _, v1_artifact = v1_bundle
    monkeypatch.setattr(settings, "CLOUD_AGENT_SPRITES_EGRESS_DEFAULT", "standard")
    host = _v1_host(v1_artifact)
    host.resource["allocation_pending"] = False
    host.resource["sprites_id"] = "sprite-v1-layered"
    base_identity = resource_identity(host.resource)
    host.resource["provisioning"] = "layers"
    host.resource["layers"] = {"system-base": {"version": 1, "state": "ready"}}
    # provisioning & layers metadata must never mutate resource_identity().
    assert resource_identity(host.resource) == base_identity

    desktop_ready = False
    policy_updates: list[list[dict]] = []

    def v1_handler(request: httpx.Request):
        if request.url.path.endswith("/policy/network"):
            policy_updates.append(json.loads(request.content)["rules"])
            return httpx.Response(204)
        return httpx.Response(200, json=_v1_metadata(host.resource, status="running"))

    async def fake_exec(name, argv, **kwargs):
        nonlocal desktop_ready
        assert "/opt/puppyone-agent/layers/run.mjs" in argv
        if "ensure" in argv and "desktop" in argv:
            desktop_ready = True
            return '{"layer":"desktop","event":"done"}\n'
        if "status" in argv:
            return json.dumps(
                {
                    "layers": {
                        "system-base": {"available": 1, "installed": 1, "state": "ready"},
                        "computer-use": {"available": 1, "installed": 1, "state": "ready"},
                        "desktop": {
                            "available": 1,
                            "installed": 1 if desktop_ready else None,
                            "state": "ready" if desktop_ready else "not_installed",
                        },
                    },
                    "plan": {"desktop": {"version": 1, "allowed": True, "reason": None}},
                    "plan_written_at": "2026-12-08T10:00:00Z",
                }
            )
        return ""

    exec_mock = AsyncMock(side_effect=fake_exec)
    provider, v1_http, v2_http, _, _ = _make_routed_provider(v1_handler, v1_exec_mock=exec_mock)
    async with v1_http, v2_http:
        assert await provider.is_desktop_installed(host) is False
        assert await provider.ensure_desktop_installed(host) is True
        assert await provider.is_desktop_installed(host) is True
        # Second call is a fast-path no-op.
        assert await provider.ensure_desktop_installed(host) is False
        # Network opened dl.google.com and restored standard once.
        assert len(policy_updates) == 2
        assert any(r.get("domain") == "dl.google.com" for r in policy_updates[0])
        assert not any(r.get("domain") == "dl.google.com" for r in policy_updates[1])

    # Screen session shares BACKGROUND_TASKS with background desktop installs on layered Sprites.
    clear_background_tasks()
    try:
        gate = asyncio.Event()
        ensure_calls = 0
        screen_desktop_installed = False

        class SlowLayeredRuntime:
            @staticmethod
            def install_network(h, domains=()):
                from contextlib import asynccontextmanager

                @asynccontextmanager
                async def _noop():
                    yield

                return _noop()

            async def run_layers(self, h, argv, *, stdin=None, timeout=120.0):
                nonlocal ensure_calls, screen_desktop_installed
                if argv[0] == "plan" and "--status" in argv:
                    argv = ["status"]
                if argv[0] == "ensure":
                    ensure_calls += 1
                    await gate.wait()
                    screen_desktop_installed = True
                    return '{"layer":"desktop","event":"done"}\n'
                if argv[0] == "status":
                    return json.dumps(
                        {
                            "layers": {
                                "system-base": {"available": 1, "installed": 1, "state": "ready"},
                                "computer-use": {"available": 1, "installed": 1, "state": "ready"},
                                "desktop": {
                                    "available": 1,
                                    "installed": 1 if screen_desktop_installed else None,
                                    "state": "ready" if screen_desktop_installed else "not_installed",
                                },
                            }
                        }
                    )
                return ""

            async def aclose(self):
                pass

        host_row = {
            "id": host.resource["workbench_id"],
            "user_id": "owner-1",
            "project_id": "proj-layered",
            "is_default": True,
            "workbench_kind": "project_host",
            "agent_registration_id": None,
            "owner_deleted_at": None,
            "state": "running",
            "generation": host.execution_id,
            "binding": {
                "provider": "sprites",
                "profile": "desktop",
                "artifact": v1_artifact,
                "api_version": "v1",
            },
            "resource": dict(host.resource),
            "sandbox_settings": {},
        }
        repo = SimpleNamespace(
            context=lambda user, project: {"workbench": host_row, "facts": {}, "revision": {"v": 1}},
            get=lambda wid: host_row,
            activity=lambda *a, **kw: None,
        )
        auth = SimpleNamespace(authorize_facts=lambda *a, **kw: SimpleNamespace(org_id="org-1"))
        service = WorkbenchService(
            transport=SimpleNamespace(),
            filesystem=SimpleNamespace(),
            billing=SimpleNamespace(),
            repository=repo,
            authorization=auth,
        )
        service.channel_factory = lambda row: SimpleNamespace(runtime=SlowLayeredRuntime(), resource=row["resource"])
        service.desktop_entitled = AsyncMock(return_value=(True, "paid"))
        service.connection = AsyncMock(return_value=None)

        screen = WorkspaceScreen(
            service,
            tickets=ScreenTickets(secret="test-screen-secret-0123456789abcdef"),
            wake_wait_seconds=0.05,
            wake_poll_seconds=0.01,
        )
        with pytest.raises(WorkspaceError) as starting:
            await screen.session("owner-1", "proj-layered")
        assert starting.value.status_code == 409
        assert host.resource["resource_id"] in BACKGROUND_TASKS
        assert ensure_calls == 1

        gate.set()
        await asyncio.sleep(0.05)
        issued = await screen.session("owner-1", "proj-layered")
        assert issued["ticket"]
        assert ensure_calls == 1
    finally:
        clear_background_tasks()
