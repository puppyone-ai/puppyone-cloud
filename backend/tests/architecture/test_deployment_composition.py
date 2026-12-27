"""One business graph, two installations. No Docker daemon or vendor SDK required."""

import ast
import json
from pathlib import Path

import pytest
import yaml
from pydantic import ValidationError

from src.composition.deployment import describe_deployment
from src.config import Settings, settings
from src.platform.sandbox import runtime_provider, workspace_providers
from src.platform.sandbox.errors import WorkspaceUnavailable
from src.platform.sandbox.placement import resolve_project_provider, select_computer

ROOT = Path(__file__).resolve().parents[3]


def production(**options):
    return Settings(
        _env_file=None,
        **{
            "APP_ENV": "production",
            "DEBUG": False,
            "SKIP_AUTH": False,
            "JWT_SECRET": "j" * 40,
            "INTERNAL_API_SECRET": "i" * 40,
            "MCP_TOKEN_SECRET": "m" * 40,
            "ACCESS_CREDENTIAL_HASH_SECRET": "a" * 40,
            "ALLOWED_HOSTS": ["https://example.test"],
            "NOTIFICATIONS_REDIS_URL": "redis://redis:6379/1",
            "CLOUD_COMPUTE_ENABLED": False,
            "REPOSITORY_POLICY": "open",
            "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS": "",
            **options,
        },
    )


def test_deployment_identity_does_not_route_business_code():
    root = ROOT / "backend/src/platform"
    for path in root.rglob("*.py"):
        text = path.read_text()
        if not any(
            s in text
            for s in (
                "DEPLOYMENT_MODE",
                "SELF_HOSTED",
                "MANAGED_CLOUD",
                "sandbox.providers",
                "src.composition",
            )
        ):
            continue
        for node in ast.walk(ast.parse(text)):
            if isinstance(node, ast.Attribute):
                assert node.attr not in {"DEPLOYMENT_MODE", "SELF_HOSTED", "MANAGED_CLOUD"}, path
            if isinstance(node, ast.ImportFrom):
                target = node.module or ""
                assert not target.startswith("src.composition"), path
                if path.relative_to(root).parts[0] != "sandbox":
                    assert not target.startswith("src.platform.sandbox.providers"), path


def test_base_has_one_unprivileged_backend_image_and_no_fleet():
    services = yaml.safe_load((ROOT / "docker/docker-compose.yml").read_text())["services"]
    for name in (
        "api",
        "device-gateway",
        "mcp",
        "upload-worker",
        "import-worker",
        "synchronize-worker",
        "storage-init",
    ):
        role = services[name]
        assert not role.get("privileged") and not role.get("volumes")
        assert "DOCKER_HOST" not in role["environment"]
        assert role["image"] == services["api"]["image"]
        if name != "storage-init":
            assert (
                role["depends_on"]["storage-init"]["condition"] == "service_completed_successfully"
            )
    assert "agent-worker" not in services
    assert services["api"]["environment"]["CLOUD_COMPUTE_ENABLED"] == "false"


def test_capabilities_are_allowlisted_and_do_not_disclose_secrets():
    c = production(
        PUBLIC_URL="https://test.example/",
        FRONTEND_URL="https://test.example/",
        HOST_GATEWAY_INTERNAL_SECRET="hidden",
        CLOUD_SCREEN_TURN_SECRET="not_public",
    )
    data = describe_deployment(c)
    assert data == {
        "schemaVersion": 1,
        "apiBase": "https://test.example/api/v1",
        "webOrigin": "https://test.example",
        "capabilities": {
            "personalComputers": False,
            "cloudComputers": False,
            "cloudScreen": False,
            "isolatedAgents": False,
            "billing": False,
            "inference": "native",
            "screenRelay": False,
        },
    }
    assert "hidden" not in json.dumps(data)


def test_disabling_compute_blocks_new_and_bound_providers(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_COMPUTE_ENABLED", False)
    assert workspace_providers() == ()
    with pytest.raises(ValueError, match="disabled"):
        select_computer()
    with pytest.raises(WorkspaceUnavailable):
        runtime_provider("docker")
    with pytest.raises(ValidationError, match="Workspace processes"):
        production(SERVICE_ROLE="agent_worker")


def test_trusted_docker_requires_explicit_selection_and_preserves_existing_bindings(monkeypatch):
    enabled = {
        "CLOUD_COMPUTE_ENABLED": True,
        "CLOUD_AGENT_SANDBOX_PROVIDER": "docker",
        "CLOUD_AGENT_COLLAB_MODE": "shared_machine",
    }
    with pytest.raises(ValidationError, match="no Docker fallback"):
        production(**enabled)
    c = production(**enabled, COMPUTE_ISOLATION="trusted_single_tenant")
    assert c.CLOUD_COMPUTE_ENABLED
    with pytest.raises(ValidationError, match="explicit Docker"):
        production(
            **enabled,
            COMPUTE_ISOLATION="trusted_single_tenant",
            CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS="sprites_v2",
        )
    monkeypatch.setattr(settings, "CLOUD_AGENT_SANDBOX_PROVIDER", "sprites_v2")
    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "docker")
    assert resolve_project_provider() == "sprites_v2"
    assert resolve_project_provider({"binding": {"provider": "docker"}}) == "docker"
    assert workspace_providers() == ("sprites_v2", "docker")


def test_inference_cannot_silently_switch_payers():
    values = {
        "OPERATOR_AI_KEY": "fixture",
        "OPERATOR_AI_MODEL": "example",
        "OPERATOR_AI_URL": "https://example.test/v1",
    }
    assert describe_deployment(production(**values))["capabilities"]["inference"] == "operator"
    with pytest.raises(ValidationError):
        production(**values, MANAGED_AI_ENABLED=True)
    with pytest.raises(ValidationError):
        production(**(values | {"OPERATOR_AI_URL": "http://example.test/v1"}))
    with pytest.raises(ValidationError):
        production(MANAGED_AI_ENABLED=True)


def test_microvm_is_an_explicit_isolated_installation():
    options = dict(
        CLOUD_COMPUTE_ENABLED=True,
        CLOUD_AGENT_SANDBOX_PROVIDER="microvm",
        CLOUD_AGENT_MICROVM_TARGET_ID="engine-a",
        COMPUTE_ISOLATION="isolated",
        CLOUD_AGENT_MICROVM_IMAGE="test/worker@sha256:" + "a" * 64,
        SANDBOX_REAPER_ENABLED=True,
        CLOUD_AGENT_COLLAB_MODE="shared_machine",
    )
    assert production(**options).configured_compute_provider() == "microvm"
    for invalid in (
        dict(CLOUD_AGENT_MICROVM_IMAGE="worker:latest"),
        dict(CLOUD_AGENT_MICROVM_RUNTIME="runc"),
        dict(CLOUD_AGENT_SANDBOX_PROFILE="desktop"),
        dict(CLOUD_AGENT_COLLAB_MODE="fly_host_export"),
        dict(COMPUTE_ISOLATION="trusted_single_tenant"),
        dict(CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS="docker"),
        dict(SANDBOX_REAPER_ENABLED=False),
    ):
        with pytest.raises(ValidationError):
            production(**{**options, **invalid})


def test_membership_does_not_override_managed_screen_billing():

    assert Settings(_env_file=None).SCREEN_ADMISSION == "subscription"
    assert Settings(_env_file=None, SCREEN_ADMISSION="membership", ENTITLEMENTS_MODE="disabled")
    for mode in ("db", "local"):
        with pytest.raises(ValueError, match="Membership-only"):
            Settings(_env_file=None, SCREEN_ADMISSION="membership", ENTITLEMENTS_MODE=mode)
