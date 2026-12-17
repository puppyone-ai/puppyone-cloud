"""A Fly-only Agent deployment must not enable Docker or require unused E2B."""

import base64

import pytest

from src.config import Settings


def hosted(**values):
    # Isolate this validator from unrelated hosted deployment prerequisites.
    return Settings.model_construct(
        APP_ENV="production",
        SANDBOX_TYPE="e2b",
        E2B_API_KEY="",
        SANDBOX_REAPER_ENABLED=True,
        **values,
    )


def test_fly_only_hosted_agent_requires_its_own_credentials():
    value = hosted(CLOUD_AGENT_SANDBOX_PROVIDER="fly")
    with pytest.raises(ValueError, match="CLOUD_AGENT_FLY_APP"):
        value.enforce_hosted_sandbox_safety()
    value.CLOUD_AGENT_FLY_APP, value.CLOUD_AGENT_FLY_TOKEN = "test-app", "test-token"
    with pytest.raises(ValueError, match="pinned by digest"):
        value.enforce_hosted_sandbox_safety()
    value.CLOUD_AGENT_FLY_IMAGE = "registry.fly.io/test-app@sha256:" + "a" * 64
    assert value.enforce_hosted_sandbox_safety() is value
    value.SANDBOX_TYPE = "docker"
    with pytest.raises(ValueError, match="no Docker fallback"):
        value.enforce_hosted_sandbox_safety()


@pytest.mark.parametrize("provider", ["auto", "e2b", "docker"])
def test_hosted_agent_cannot_fall_back_to_docker(provider):
    with pytest.raises(ValueError):
        hosted(CLOUD_AGENT_SANDBOX_PROVIDER=provider).enforce_hosted_sandbox_safety()


def test_sprites_only_hosted_agent_validates_its_own_credentials():
    value = hosted(CLOUD_AGENT_SANDBOX_PROVIDER="sprites")
    with pytest.raises(ValueError, match="SPRITES_TOKEN"):
        value.enforce_hosted_sandbox_safety()
    value.CLOUD_AGENT_SPRITES_TOKEN = "fixture"
    with pytest.raises(ValueError, match="CLOUD_AGENT_SPRITES_IMAGE"):
        value.enforce_hosted_sandbox_safety()
    value.CLOUD_AGENT_SPRITES_IMAGE = "ghcr.io/puppyone-ai/puppyone-sandbox@sha256:" + "a" * 64
    assert value.enforce_hosted_sandbox_safety() is value
    assert value.E2B_API_KEY == ""
    value.CLOUD_AGENT_SPRITES_IMAGE_AUTH = "not-valid-base64!!!"
    with pytest.raises(ValueError, match="CLOUD_AGENT_SPRITES_IMAGE_AUTH"):
        value.enforce_hosted_sandbox_safety()
    value.CLOUD_AGENT_SPRITES_IMAGE_AUTH = base64.b64encode(b"fixture-user:fixture-pass").decode()
    assert value.enforce_hosted_sandbox_safety() is value
    value.SANDBOX_REAPER_ENABLED = False
    with pytest.raises(ValueError, match="SANDBOX_REAPER_ENABLED"):
        value.enforce_hosted_sandbox_safety()


@pytest.mark.parametrize("role", ["upload_worker", "import_worker", "synchronize_worker", "mcp_server"])
def test_roles_without_workspaces_need_no_workspace_credentials(role):
    # Staging incident: the Sprites default crashed these workers, which hold none.
    for provider in ("sprites", "fly"):
        value = hosted(SERVICE_ROLE=role, CLOUD_AGENT_SANDBOX_PROVIDER=provider)
        assert value.enforce_hosted_sandbox_safety() is value
    with pytest.raises(ValueError, match="no Docker fallback"):
        hosted(SERVICE_ROLE=role, CLOUD_AGENT_SANDBOX_PROVIDER="docker").enforce_hosted_sandbox_safety()


@pytest.mark.parametrize("role", ["api", "agent_worker", "ssh_gateway"])
def test_workspace_roles_still_fail_fast_without_provider_credentials(role):
    with pytest.raises(ValueError, match="SPRITES_TOKEN"):
        hosted(SERVICE_ROLE=role, CLOUD_AGENT_SANDBOX_PROVIDER="sprites").enforce_hosted_sandbox_safety()


def test_hosted_explicit_v2_rejects_unmapped_legacy_token_and_cross_generation_reuse():
    value = hosted(
        CLOUD_AGENT_SANDBOX_PROVIDER="sprites_v2",
        CLOUD_AGENT_SPRITES_API_MODE="v1",
        CLOUD_AGENT_SPRITES_TOKEN="legacy",
        CLOUD_AGENT_SPRITES_IMAGE="repo@sha256:" + "c" * 64,
    )
    with pytest.raises(ValueError, match="CLOUD_AGENT_SPRITES_V2_TOKEN"):
        value.enforce_hosted_sandbox_safety()
    value.CLOUD_AGENT_SPRITES_V2_TOKEN = "fixture-v2"
    assert value.enforce_hosted_sandbox_safety() is value
    assert not value.sprites_token("sprites_v1")
    value.CLOUD_AGENT_SPRITES_LEGACY_API_MODE = "v1"
    assert value.sprites_token("sprites_v1") == "legacy"
    value.CLOUD_AGENT_SPRITES_V2_TOKEN = "legacy"
    with pytest.raises(ValueError, match="separate organization tokens"):
        value.enforce_hosted_sandbox_safety()


def test_hosted_fly_rollback_requires_credentials_for_retained_sprites():
    value = hosted(
        CLOUD_AGENT_SANDBOX_PROVIDER="fly",
        CLOUD_AGENT_FLY_APP="app",
        CLOUD_AGENT_FLY_TOKEN="fixture",
        CLOUD_AGENT_FLY_IMAGE="registry.fly.io/app@sha256:" + "a" * 64,
        CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS="sprites_v1,sprites_v2",
        CLOUD_AGENT_SPRITES_V1_TOKEN="first",
    )
    with pytest.raises(ValueError, match="CLOUD_AGENT_SPRITES_V2_TOKEN"):
        value.enforce_hosted_sandbox_safety()
    value.CLOUD_AGENT_SPRITES_V2_TOKEN = "second"
    assert value.enforce_hosted_sandbox_safety() is value
