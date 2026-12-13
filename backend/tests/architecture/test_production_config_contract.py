"""Production Railway configuration contract.

Constructs production Settings using ONLY the environment variable names recorded
in ``production_env_names.json`` (which holds names only — never real values).

Checks two invariants on every PR:
  1. New code can boot under the existing production Railway variable set for
     every backend service role. If new code starts requiring a variable that
     production does not have, this test fails red.
  2. Outputs the deterministic list of product features that remain disabled in
     production because their optional configuration variables are absent.
"""

from __future__ import annotations

import base64
import json
import os
import re
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from src.config import Settings
from src.infra.queue_config import QueueConnectionConfig
from src.infra.s3.config import S3Settings
from src.platform.access.adapters.ssh.config import SshSettings
from src.platform.office.config import OfficeSettings
from src.platform.template_registry.config import TemplateRegistrySettings

pytestmark = pytest.mark.contract

BACKEND_ROOT = Path(__file__).resolve().parents[2]
MANIFEST_PATH = Path(__file__).with_name("production_env_names.json")
RAILWAY_SERVICES_PATH = BACKEND_ROOT / "deploy" / "railway-release-services.json"
START_SERVICE_SCRIPT = BACKEND_ROOT / "scripts" / "start-service.sh"

ENV_NAME_RE = re.compile(r"^[A-Z][A-Z0-9_]*$")
SYNTHETIC_DIGEST = "0" * 64
SYNTHETIC_AES_KEY = base64.b64encode(bytes(range(32))).decode("ascii")
SYNTHETIC_SSH_KEY = "synthetic-fixture-ssh-key-not-a-secret"


def _synthetic_value_for(
    name: str,
    *,
    service_role: str,
    sandbox_provider_profile: str = "fly",
) -> str:
    """Return a deterministic, non-secret, schema-valid fixture value for an env var name."""
    fixed: dict[str, str] = {
        "APP_ENV": "production",
        "APP_NAME": "ContextBase",
        "VERSION": "1.0.0",
        "DEBUG": "false",
        "SERVICE_ROLE": service_role,
        "PORT": "8000",
        "WEB_CONCURRENCY": "2",
        "ALLOWED_HOSTS": "https://try.puppyone.ai",
        "PUBLIC_URL": "https://api.puppyone.ai",
        "FRONTEND_URL": "https://try.puppyone.ai",
        "MAIN_SERVICE_URL": "https://api.puppyone.ai",
        "MCP_SERVER_URL": "https://mcp.railway.internal",
        "SUPABASE_URL": "https://fixture.supabase.co",
        "SUPABASE_PUBLIC_URL": "https://fixture.supabase.co",
        "SUPABASE_KEY": "fixture-supabase-service-key-not-a-secret",
        "SUPABASE_ANON_KEY": "fixture-supabase-anon-key-not-a-secret",
        "S3_ENDPOINT_URL": "https://s3.example.invalid",
        "S3_BUCKET_NAME": "fixture-bucket",
        "S3_REGION": "us-east-1",
        "S3_ACCESS_KEY_ID": "fixture-s3-access-key",
        "S3_SECRET_ACCESS_KEY": "fixture-s3-secret-key",
        "ETL_REDIS_URL": "redis://redis.railway.internal:6379/0",
        "NOTIFICATIONS_REDIS_URL": "redis://redis.railway.internal:6379/1",
        # Distinct >=32 char synthetic secrets (never real credentials)
        "JWT_SECRET": "fixture-jwt-secret-distinct-value-0000000001",
        "MCP_TOKEN_SECRET": "fixture-mcp-token-secret-distinct-0000000002",
        "INTERNAL_API_SECRET": "fixture-internal-api-secret-value-0000000003",
        "ACCESS_CREDENTIAL_HASH_SECRET": "fixture-access-credential-secret--0000000004",
        "PUPPYPAY_INTERNAL_API_SECRET": "fixture-puppypay-internal-secret--0000000005",
        "HOST_GATEWAY_INTERNAL_SECRET": "fixture-host-gateway-secret-value-0000000006",
        "CHAT_APPS_CODE_HASH_SECRET": "fixture-chat-apps-code-hash-value-0000000007",
        "CHAT_APPS_ENCRYPTION_KEY": SYNTHETIC_AES_KEY,
        "DB_CONNECTOR_ENCRYPTION_KEY": SYNTHETIC_AES_KEY,
        "PUPPYONE_OFFICE_JWT_SECRET": "fixture-office-jwt-secret-distinct-0000000008",
        "PUPPYONE_OFFICE_CAPABILITY_SECRET": "fixture-office-capability-secret---0000000009",
        "JWT_ALGORITHM": "HS256",
        "HOST_DERIVED_STORAGE_MODE": "ephemeral",
        "SANDBOX_TYPE": "e2b",
        "SANDBOX_REAPER_ENABLED": "true",
        "CLOUD_AGENT_SANDBOX_PROVIDER": sandbox_provider_profile,
        "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS": "fly",
        "CLOUD_AGENT_FLY_APP": "fixture-fly-app",
        "CLOUD_AGENT_FLY_TOKEN": "fixture-fly-token-not-real",
        "CLOUD_AGENT_FLY_REGION": "sin",
        "CLOUD_AGENT_FLY_IMAGE": f"registry.fly.io/fixture-fly-app@sha256:{SYNTHETIC_DIGEST}",
        "CLOUD_AGENT_FLY_DESKTOP_IMAGE": f"registry.fly.io/fixture-fly-desktop@sha256:{SYNTHETIC_DIGEST}",
        "CLOUD_AGENT_SPRITES_TOKEN": "fixture-sprites-token-not-real",
        "CLOUD_AGENT_SPRITES_API_MODE": "v2",
        "CLOUD_AGENT_SPRITES_IMAGE": f"ghcr.io/puppyone-ai/sandbox@sha256:{SYNTHETIC_DIGEST}",
        "E2B_API_KEY": "fixture-e2b-key-not-real",
        "ENTITLEMENTS_MODE": "db",
        "BILLING_ENFORCEMENT": "required",
        "BILLING_UI_ENABLED": "true",
        "BILLING_WRITES_ENABLED": "false",
        "BILLING_PURCHASE_ORG_IDS": "*",
        "SEAT_BILLING_MODE": "shadow",
        "RUNTIME_METERING_MODE": "shadow",
        "STORAGE_ENFORCEMENT_MODE": "shadow",
        "PUPPYPAY_BASE_URL": "https://puppypay.example.invalid",
        "PUPPYPAY_TIMEOUT_SECONDS": "10",
        "MANAGED_AI_ENABLED": "false",
        "HOST_DEVICES_ENABLED": "false",
        "HOST_GATEWAY_INTERNAL_URL": "http://device-gateway.railway.internal:8000",
        "HOST_GATEWAY_PUBLIC_URL": "https://hosts.puppyone.ai",
        "HOST_SSH_CA_PRIVATE_KEY": SYNTHETIC_SSH_KEY,
        "OCR_PROVIDER": "deepseek",
        "DEEPINFRA_API_KEY": "fixture-deepinfra-key-not-real",
        "WORKSPACE_SSH_HOST_KEY": SYNTHETIC_SSH_KEY,
        "WORKSPACE_SSH_PUBLIC_HOST": "ssh.puppyone.ai",
        "WORKSPACE_SSH_PUBLIC_HOST_KEY": "ssh-ed25519 AAAAfixture",
        "WORKSPACE_SSH_PUBLIC_PORT": "2222",
    }
    if name in fixed:
        return fixed[name]
    if name.endswith("_ENABLED"):
        return "false"
    if name.endswith("_URL"):
        return "https://fixture.example.invalid"
    if name.endswith("_PORT"):
        return "8000"
    if name.endswith("_SECONDS") or name.endswith("_COUNT") or name.endswith("_SIZE"):
        return "60"
    if name.endswith("_SECRET") or name.endswith("_KEY") or name.endswith("_TOKEN"):
        return f"fixture-{name.lower()}-placeholder-000000000000000000"
    return f"fixture-{name.lower()}"


def build_production_env(
    env_names: list[str],
    *,
    service_role: str,
    sandbox_provider_profile: str = "fly",
) -> dict[str, str]:
    """Build an isolated environment dict containing ONLY the listed variable names."""
    return {
        name: _synthetic_value_for(
            name,
            service_role=service_role,
            sandbox_provider_profile=sandbox_provider_profile,
        )
        for name in env_names
    }


def instantiate_production_settings(
    monkeypatch: pytest.MonkeyPatch,
    env_names: list[str],
    *,
    service_role: str,
    sandbox_provider_profile: str = "fly",
) -> dict[str, Any]:
    """Clear process env, inject ONLY the listed production variable names, and load all config models."""
    isolated = build_production_env(
        env_names,
        service_role=service_role,
        sandbox_provider_profile=sandbox_provider_profile,
    )
    for key in list(os.environ):
        monkeypatch.delenv(key, raising=False)
    for key, value in isolated.items():
        monkeypatch.setenv(key, value)

    loaded: dict[str, Any] = {
        "settings": Settings(_env_file=None),
        "s3": S3Settings(_env_file=None),
        "queue": QueueConnectionConfig(_env_file=None),
        "office": OfficeSettings(_env_file=None),
        "templates": TemplateRegistrySettings(_env_file=None),
    }
    if service_role == "ssh_gateway":
        loaded["ssh"] = SshSettings(_env_file=None)
    return loaded


def evaluate_disabled_features(env_names: set[str], settings_obj: Settings) -> dict[str, list[str]]:
    """Return `{feature_name: [missing_env_vars]}` for features disabled under this env set."""
    disabled: dict[str, list[str]] = {}

    if not settings_obj.HOST_DEVICES_ENABLED or "HOST_DEVICES_ENABLED" not in env_names:
        missing = sorted(
            v
            for v in (
                "HOST_DEVICES_ENABLED",
                "HOST_GATEWAY_INTERNAL_URL",
                "HOST_GATEWAY_INTERNAL_SECRET",
                "HOST_SSH_CA_PRIVATE_KEY",
            )
            if v not in env_names
        )
        disabled["host_devices"] = missing or ["HOST_DEVICES_ENABLED=false"]

    platforms = settings_obj.chat_app_platforms
    if "slack" not in platforms:
        disabled["chat_apps_slack"] = sorted(
            v
            for v in (
                "CHAT_APPS_PLATFORMS",
                "CHAT_APPS_ENCRYPTION_KEY",
                "CHAT_APPS_CODE_HASH_SECRET",
                "CHAT_APPS_SLACK_CLIENT_ID",
                "CHAT_APPS_SLACK_CLIENT_SECRET",
                "CHAT_APPS_SLACK_SIGNING_SECRET",
            )
            if v not in env_names
        ) or ["CHAT_APPS_PLATFORMS lacks slack"]

    if "telegram" not in platforms:
        disabled["chat_apps_telegram"] = sorted(
            v
            for v in (
                "CHAT_APPS_PLATFORMS",
                "CHAT_APPS_ENCRYPTION_KEY",
                "CHAT_APPS_CODE_HASH_SECRET",
                "CHAT_APPS_TELEGRAM_BOT_TOKEN",
                "CHAT_APPS_TELEGRAM_BOT_USERNAME",
                "CHAT_APPS_TELEGRAM_WEBHOOK_SECRET",
            )
            if v not in env_names
        ) or ["CHAT_APPS_PLATFORMS lacks telegram"]

    if "wecom" not in platforms:
        disabled["chat_apps_wecom"] = sorted(
            v
            for v in (
                "CHAT_APPS_PLATFORMS",
                "CHAT_APPS_ENCRYPTION_KEY",
                "CHAT_APPS_CODE_HASH_SECRET",
            )
            if v not in env_names
        ) or ["CHAT_APPS_PLATFORMS lacks wecom"]

    if not settings_obj.MANAGED_AI_ENABLED:
        disabled["managed_ai"] = sorted(
            v
            for v in ("MANAGED_AI_ENABLED", "MANAGED_AI_OPENROUTER_KEY", "MANAGED_AI_PROVIDERS")
            if v not in env_names
        ) or ["MANAGED_AI_ENABLED=false"]

    if settings_obj.CLOUD_AGENT_SANDBOX_PROVIDER != "sprites" or "CLOUD_AGENT_SPRITES_TOKEN" not in env_names:
        disabled["sprites_sandbox"] = sorted(
            v
            for v in ("CLOUD_AGENT_SPRITES_TOKEN", "CLOUD_AGENT_SPRITES_IMAGE")
            if v not in env_names
        ) or [f"CLOUD_AGENT_SANDBOX_PROVIDER={settings_obj.CLOUD_AGENT_SANDBOX_PROVIDER}"]

    if "CLOUD_AGENT_FLY_DESKTOP_IMAGE" not in env_names:
        disabled["fly_desktop_profile"] = ["CLOUD_AGENT_FLY_DESKTOP_IMAGE"]

    if "PUPPYONE_OFFICE_ENABLED" not in env_names:
        disabled["office_editing"] = sorted(
            v
            for v in (
                "PUPPYONE_OFFICE_ENABLED",
                "PUPPYONE_OFFICE_JWT_SECRET",
                "PUPPYONE_OFFICE_CAPABILITY_SECRET",
            )
            if v not in env_names
        )

    if not any(
        v in env_names
        for v in (
            "CLOUD_SCREEN_TURN_URLS",
            "CLOUD_SCREEN_TURN_REGIONAL_URLS",
            "CLOUD_SCREEN_CF_TURN_KEY_ID",
        )
    ):
        disabled["webrtc_turn_relay"] = [
            "CLOUD_SCREEN_CF_TURN_API_TOKEN",
            "CLOUD_SCREEN_CF_TURN_KEY_ID",
            "CLOUD_SCREEN_TURN_URLS",
        ]

    if not settings_obj.ACCESS_LIFECYCLE_ENABLED:
        disabled["access_lifecycle"] = ["ACCESS_LIFECYCLE_ENABLED"]

    if not settings_obj.AGENT_OPEN_LINKS_ENABLED:
        disabled["agent_open_links"] = ["AGENT_OPEN_LINKS_ENABLED"]

    if not settings_obj.ENABLE_OCR:
        disabled["ocr_smart_parse"] = ["ENABLE_OCR"]

    return disabled


def _load_manifest() -> dict[str, Any]:
    return json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))


def test_production_env_manifest_holds_only_names_and_covers_all_required_backend_services():
    manifest = _load_manifest()
    railway = json.loads(RAILWAY_SERVICES_PATH.read_text(encoding="utf-8"))
    start_script = START_SERVICE_SCRIPT.read_text(encoding="utf-8")

    required_backend_roles = {
        name for name, spec in railway["services"].items() if spec.get("root_directory") == "backend"
    }
    declared_services = manifest["services"]
    assert required_backend_roles <= set(declared_services), (
        f"Missing required backend services in {MANIFEST_PATH.name}: "
        f"{sorted(required_backend_roles - set(declared_services))}"
    )

    for service_name, spec in declared_services.items():
        role = spec["service_role"]
        assert f"  {role})" in start_script, (
            f"Service role {role!r} in {MANIFEST_PATH.name} is not handled by scripts/start-service.sh"
        )
        names = spec["env_names"]
        assert isinstance(names, list) and names, f"{service_name} must declare non-empty env_names"
        assert len(names) == len(set(names)), f"{service_name} contains duplicate env variable names"
        for var_name in names:
            assert isinstance(var_name, str) and ENV_NAME_RE.fullmatch(var_name), (
                f"Invalid variable name {var_name!r} in {service_name}; "
                "manifest must contain ONLY variable names (never values or KEY=VALUE pairs)"
            )


@pytest.mark.parametrize("service_name", sorted(_load_manifest()["services"]))
def test_service_boots_under_production_env_names(monkeypatch: pytest.MonkeyPatch, service_name: str):
    manifest = _load_manifest()
    spec = manifest["services"][service_name]
    profile = manifest.get("sandbox_provider_profile", "fly")
    loaded = instantiate_production_settings(
        monkeypatch,
        spec["env_names"],
        service_role=spec["service_role"],
        sandbox_provider_profile=profile,
    )
    settings_obj: Settings = loaded["settings"]
    assert settings_obj.APP_ENV == "production"
    assert settings_obj.SKIP_AUTH is False
    assert settings_obj.SERVICE_ROLE == spec["service_role"]


def test_api_disabled_features_report_is_explicit_and_deterministic(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
):
    manifest = _load_manifest()
    api_spec = manifest["services"]["api"]
    loaded = instantiate_production_settings(
        monkeypatch,
        api_spec["env_names"],
        service_role="api",
        sandbox_provider_profile=manifest.get("sandbox_provider_profile", "fly"),
    )
    disabled = evaluate_disabled_features(set(api_spec["env_names"]), loaded["settings"])
    # Emit the disabled feature list so CI logs document what production disables.
    print("\nProduction disabled features under current production_env_names.json:")
    for feature, missing_vars in sorted(disabled.items()):
        print(f"  - {feature}: missing {', '.join(missing_vars)}")

    captured = capsys.readouterr().out
    assert "Production disabled features" in captured
    # Production currently keeps Slack chat apps and Host devices disabled.
    assert "chat_apps_slack" in disabled
    assert "host_devices" in disabled


@pytest.mark.parametrize(
    "dropped_var",
    [
        "JWT_SECRET",
        "MCP_TOKEN_SECRET",
        "ACCESS_CREDENTIAL_HASH_SECRET",
        "NOTIFICATIONS_REDIS_URL",
        "CLOUD_AGENT_FLY_IMAGE",
        "PUPPYPAY_INTERNAL_API_SECRET",
    ],
)
def test_missing_required_production_variable_fails_config_boot(
    monkeypatch: pytest.MonkeyPatch, dropped_var: str
):
    manifest = _load_manifest()
    api_vars = [v for v in manifest["services"]["api"]["env_names"] if v != dropped_var]
    with pytest.raises(ValidationError):
        instantiate_production_settings(
            monkeypatch,
            api_vars,
            service_role="api",
            sandbox_provider_profile=manifest.get("sandbox_provider_profile", "fly"),
        )
