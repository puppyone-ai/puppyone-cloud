from __future__ import annotations

import pytest
from pydantic import ValidationError

from src.config import Settings


def settings(**overrides):
    return Settings(_env_file=None, **overrides)


def test_purchase_rollout_is_exact_and_empty_is_closed():
    value = settings(BILLING_PURCHASE_ORG_IDS=" org-1, org-2,org-1 ")
    assert value.BILLING_PURCHASE_ORG_IDS == "org-1,org-2"
    assert value.billing_purchase_allowed("org-1")
    assert not value.billing_purchase_allowed("org-10")
    assert not settings(BILLING_PURCHASE_ORG_IDS="").billing_purchase_allowed("org-1")
    assert settings(BILLING_PURCHASE_ORG_IDS="*").billing_purchase_allowed("org-1")


def test_empty_environment_purchase_rollout_overrides_default_wildcard(monkeypatch):
    monkeypatch.setenv("BILLING_PURCHASE_ORG_IDS", "")
    assert not settings().billing_purchase_allowed("org-1")


@pytest.mark.parametrize(
    "value", ["org-1,,org-2", "org-1,*", "org*", "org 1", "org\x00", "x" * 201]
)
def test_malformed_purchase_rollout_rejects_startup(value):
    with pytest.raises(ValidationError, match="BILLING_PURCHASE_ORG_IDS"):
        settings(BILLING_PURCHASE_ORG_IDS=value)


def test_self_hosted_defaults_have_no_puppypay_dependency() -> None:
    value = settings()
    assert value.ENTITLEMENTS_MODE == "disabled"
    assert value.BILLING_UI_ENABLED is False
    assert value.BILLING_WRITES_ENABLED is False
    assert value.PUPPYPAY_BASE_URL == ""


def test_billing_ui_requires_an_explicit_control_plane_url() -> None:
    with pytest.raises(ValidationError, match="PUPPYPAY_BASE_URL"):
        settings(BILLING_UI_ENABLED=True)

    with pytest.raises(ValidationError, match="PUPPYPAY_INTERNAL_API_SECRET"):
        settings(
            ENTITLEMENTS_MODE="db",
            BILLING_UI_ENABLED=True,
            PUPPYPAY_BASE_URL="http://localhost:8100",
        )


def test_writes_require_ui_db_projection_and_service_secret() -> None:
    with pytest.raises(ValidationError, match="ENTITLEMENTS_MODE"):
        settings(
            BILLING_UI_ENABLED=True,
            BILLING_WRITES_ENABLED=True,
            PUPPYPAY_BASE_URL="http://localhost:8100",
        )
    with pytest.raises(ValidationError, match="PUPPYPAY_INTERNAL_API_SECRET"):
        settings(
            ENTITLEMENTS_MODE="db",
            BILLING_UI_ENABLED=True,
            BILLING_WRITES_ENABLED=True,
            PUPPYPAY_BASE_URL="http://localhost:8100",
        )
    with pytest.raises(ValidationError, match="BILLING_UI_ENABLED"):
        settings(
            ENTITLEMENTS_MODE="db",
            BILLING_WRITES_ENABLED=True,
            PUPPYPAY_BASE_URL="http://localhost:8100",
            PUPPYPAY_INTERNAL_API_SECRET="s" * 32,
        )


def test_hosted_billing_rejects_plain_http_control_plane() -> None:
    with pytest.raises(ValidationError, match="HTTPS"):
        settings(
            APP_ENV="staging",
            SKIP_AUTH=False,
            ENTITLEMENTS_MODE="db",
            BILLING_UI_ENABLED=True,
            PUPPYPAY_BASE_URL="http://pay.internal",
            PUPPYPAY_INTERNAL_API_SECRET="s" * 32,
        )


def test_hosted_required_mode_requires_service_credential() -> None:
    with pytest.raises(ValidationError, match="PUPPYPAY_INTERNAL_API_SECRET"):
        settings(
            APP_ENV="staging",
            SKIP_AUTH=False,
            BILLING_ENFORCEMENT="required",
            ENTITLEMENTS_MODE="db",
            PUPPYPAY_BASE_URL="https://pay.internal",
        )


def test_hosted_db_projection_requires_control_plane_even_before_enforcement() -> None:
    with pytest.raises(ValidationError, match="PUPPYPAY_BASE_URL"):
        settings(
            APP_ENV="staging",
            SKIP_AUTH=False,
            ENTITLEMENTS_MODE="db",
        )


def test_shadow_enforcement_cannot_run_without_an_entitlement_source() -> None:
    with pytest.raises(ValidationError, match="ENTITLEMENTS_MODE"):
        settings(BILLING_ENFORCEMENT="shadow")


def test_hosted_puppypay_credential_is_not_the_general_internal_secret() -> None:
    shared = "s" * 32
    with pytest.raises(ValidationError, match="must be distinct"):
        settings(
            APP_ENV="staging",
            SKIP_AUTH=False,
            ENTITLEMENTS_MODE="db",
            PUPPYPAY_BASE_URL="https://pay.internal",
            PUPPYPAY_INTERNAL_API_SECRET=shared,
            INTERNAL_API_SECRET=shared,
        )


def test_runtime_timeout_cannot_exceed_reserved_standard_units() -> None:
    with pytest.raises(ValidationError, match="RUNTIME_AGENT_TIMEOUT_SECONDS"):
        settings(RUNTIME_AGENT_MAX_UNITS=1, RUNTIME_AGENT_TIMEOUT_SECONDS=61)


def test_runtime_recovery_fence_outlives_transport_retries() -> None:
    with pytest.raises(ValidationError, match="RUNTIME_BILLING_RECOVERY_RETRY_SECONDS"):
        settings(
            PUPPYPAY_TIMEOUT_SECONDS=20,
            RUNTIME_BILLING_RECOVERY_RETRY_SECONDS=30,
        )


def test_hosted_replica_local_derived_storage_must_be_ephemeral() -> None:
    value = settings(HOST_DERIVED_STORAGE_MODE="persistent")
    value.APP_ENV = "production"

    with pytest.raises(ValueError, match="ephemeral derived storage"):
        value.enforce_host_derived_storage_ephemerality()

    value.HOST_DERIVED_STORAGE_MODE = "ephemeral"
    assert value.enforce_host_derived_storage_ephemerality() is value


def test_railway_env_template_passes_production_startup_validation(monkeypatch) -> None:
    from pathlib import Path

    template = Path(__file__).resolve().parents[3] / "scripts" / "railway-env-template.txt"
    for name in (
        "APP_ENV",
        "ENVIRONMENT",
        "SKIP_AUTH",
        "JWT_SECRET",
        "MCP_TOKEN_SECRET",
        "INTERNAL_API_SECRET",
        "ACCESS_CREDENTIAL_HASH_SECRET",
        "PUPPYPAY_BASE_URL",
        "PUPPYPAY_INTERNAL_API_SECRET",
        "BILLING_UI_ENABLED",
        "BILLING_WRITES_ENABLED",
        "BILLING_PURCHASE_ORG_IDS",
        "MANAGED_AI_ENABLED",
        "ENTITLEMENTS_MODE",
        "BILLING_ENFORCEMENT",
        "SEAT_BILLING_MODE",
        "RUNTIME_METERING_MODE",
        "STORAGE_ENFORCEMENT_MODE",
        "SANDBOX_TYPE",
        "CLOUD_AGENT_SANDBOX_PROVIDER",
        "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS",
        "CLOUD_AGENT_SPRITES_TOKEN",
        "CLOUD_AGENT_SPRITES_API_VERSION",
        "CLOUD_AGENT_SPRITES_IMAGE",
        "CLOUD_AGENT_SPRITES_IMAGE_AUTH",
        "CLOUD_AGENT_SPRITES_BUNDLE",
        "CLOUD_AGENT_SPRITES_SHA256",
        "NOTIFICATIONS_REDIS_URL",
    ):
        monkeypatch.delenv(name, raising=False)

    loaded = Settings(_env_file=template)
    assert loaded.APP_ENV == "production"
    assert loaded.PUPPYPAY_BASE_URL.startswith("https://")
    assert len(loaded.PUPPYPAY_INTERNAL_API_SECRET) >= 32
    assert loaded.PUPPYPAY_INTERNAL_API_SECRET != loaded.INTERNAL_API_SECRET
    assert loaded.BILLING_UI_ENABLED is True

    enabled = Settings(_env_file=template, BILLING_WRITES_ENABLED=True, MANAGED_AI_ENABLED=True)
    assert enabled.BILLING_WRITES_ENABLED is True
    assert not enabled.billing_purchase_allowed("org-1")
    assert (
        Settings.model_fields["BILLING_PURCHASE_ORG_IDS"].get_default(
            call_default_factory=True, validated_data={"APP_ENV": "production"}
        )
        == ""
    )
    assert enabled.MANAGED_AI_ENABLED is True
