"""Materialize protected environment configuration on an ephemeral Actions VM."""

from __future__ import annotations

import json
import os
import re
from pathlib import Path

ROLES = {
    "api", "frontend", "agent_worker", "upload_worker", "import_worker",
    "synchronize_worker", "mcp_server",
}
OPTIONAL_ROLES = {"ssh_gateway", "device_gateway", "chat_gateway"}
# Optional gateways bound by a GitHub environment variable holding the
# environment-scoped Railway service id.
GATEWAY_BINDINGS = {
    "ssh_gateway": ("RAILWAY_SSH_GATEWAY_SERVICE_ID", "SSH gateway"),
    "device_gateway": ("RAILWAY_DEVICE_GATEWAY_SERVICE_ID", "Device gateway"),
    "chat_gateway": ("RAILWAY_CHAT_GATEWAY_SERVICE_ID", "Chat gateway"),
}


def release_images(source: dict[str, str]) -> dict[str, str] | None:
    """Digest-pinned images the `images` job published for this exact commit."""
    backend = source.get("RELEASE_BACKEND_IMAGE", "")
    if source.get("RELEASE_FRONTEND_IMAGE"):
        raise ValueError("Web must use a PuppyOne commit")
    if not backend and not source.get("RELEASE_IMAGES_SOURCE"):
        return None
    commit = source.get("GITHUB_SHA")
    if not commit or source.get("RELEASE_IMAGES_SOURCE") != commit:
        raise ValueError("Release images were not built from this source")
    if not re.fullmatch(r"ghcr\.io/puppyone-ai/puppyone-cloud-backend@sha256:[0-9a-f]{64}", backend):
        raise ValueError("Backend image must be digest-pinned")
    return {"backend": backend}


def bind_gateway(railway: dict, role: str, label: str, service: str) -> None:
    if not service:
        return
    if not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", service):
        raise ValueError(f"{label} service binding must be a UUID")
    services = railway.setdefault("services", {})
    existing = services.get(role)
    if existing is not None and existing.get("id") != service:
        raise ValueError(f"{label} service binding conflicts with the protected inventory")
    if any(other != role and item.get("id") == service for other, item in services.items()):
        raise ValueError(f"{label} service binding duplicates another role")
    services.setdefault(role, {"id": service})


def prepare(source: dict[str, str]) -> Path:
    environment = source.get("TARGET_ENVIRONMENT")
    branch = {"staging": "qubits", "production": "main"}.get(environment)
    if (
        branch is None
        or source.get("GITHUB_REPOSITORY") != "puppyone-ai/puppyone-cloud"
        or source.get("GITHUB_REF") != "refs/heads/" + branch
        or source.get("GITHUB_EVENT_NAME") not in {"push", "workflow_dispatch"}
    ):
        raise ValueError("Release configuration requires its protected branch")
    raw = source.get("RELEASE_CONFIG_JSON", "")
    if not raw:
        raise ValueError("PUPPYONE_RELEASE_CONFIG is missing from the GitHub environment")
    config = json.loads(raw)
    if not isinstance(config, dict) or (
        config.get("format_version") != 1 or config.get("environment") != environment
    ):
        raise ValueError("Release configuration belongs to a different environment")
    for key in ("railway_token", "redis_url"):
        if not isinstance(config.get(key), str) or not config[key].strip():
            raise ValueError("Release configuration is missing " + key)
    # Only breaking (quiescing) releases take a recovery point; the coordinator
    # proves the versioned backup bucket before it stops anything.
    if "backup_bucket" in config and not isinstance(config["backup_bucket"], str):
        raise TypeError("Release configuration backup_bucket must be a bucket name")
    # Bucket versioning is the default object recovery. "snapshot" is the
    # reviewed fallback for providers that cannot version buckets.
    recovery = config.get("object_recovery")
    if recovery is not None and (
        not isinstance(recovery, dict)
        or recovery.get("mode") not in {"versioning", "snapshot"}
        or (
            recovery["mode"] == "snapshot"
            and not all(
                isinstance(recovery.get(key), str) and recovery[key].strip()
                for key in ("approved_by", "reason")
            )
        )
    ):
        raise ValueError("Release configuration object_recovery is invalid")
    railway = config.get("railway", {})
    # Gateways can be activated after the original protected JSON was issued.
    # Bind their explicit environment-scoped service instead of silently leaving
    # a gateway on an older backend image. Never override a conflicting
    # inventory or bind one service to two process roles.
    for role, (variable, label) in GATEWAY_BINDINGS.items():
        bind_gateway(railway, role, label, source.get(variable, "").strip())
    roles = set(railway.get("services", {}))
    if not all(railway.get(key) for key in ("project_id", "environment_id")) or not (
        ROLES <= roles <= ROLES | OPTIONAL_ROLES
    ):
        raise ValueError("Release configuration needs the complete Railway inventory")
    revision = source.get("RELEASE_WEB_REVISION", "")
    if not re.fullmatch("[a-f0-9]{40}", revision):
        raise ValueError("Missing verified PuppyOne Web commit")
    config["web_revision"] = revision
    images = release_images(source)
    if images:
        config["images"] = images
    required = ("migration_environment", "acceptance")
    for key in required:
        if not isinstance(config.get(key), dict):
            raise TypeError("Release configuration is missing " + key)
    for key in ("api_url", "org_id", "email", "password"):
        if not config["acceptance"].get(key):
            raise ValueError("Release acceptance configuration is incomplete")
    if environment == "staging":
        config["acceptance"]["chunked_upload"] = True
    billing_reads = source.get("RELEASE_BILLING_READS_REQUIRED", "").strip()
    if billing_reads not in {"", "false", "true"}:
        raise ValueError("Billing read acceptance must be true or false")
    if billing_reads == "true":
        config["acceptance"]["billing_reads"] = True
    web_url = source.get("NEXT_PUBLIC_APP_URL", "").strip()
    if not web_url:
        build_args = config.get("frontend_build_args")
        if isinstance(build_args, dict):
            web_url = str(build_args.get("NEXT_PUBLIC_APP_URL", "")).strip()
    if web_url and not config["acceptance"].get("web_url"):
        if not web_url.startswith(("http://", "https://")):
            raise ValueError("Release web URL must be an http(s) URL")
        config["acceptance"]["web_url"] = web_url
    config["acceptance"].setdefault("openapi_contracts", True)
    for key in ("DATABASE_URL", "SUPABASE_URL", "SUPABASE_PROJECT_ID", "SUPABASE_SERVICE_ROLE_KEY"):
        if not source.get(key):
            raise ValueError("Protected database configuration is missing " + key)
    # connection.py binds these values to the protected Supabase project before
    # this step. Do not let a JSON secret override that database authority.
    config.update(
        database_url=source["DATABASE_URL"],
        supabase_url=source["SUPABASE_URL"],
        supabase_project_id=source["SUPABASE_PROJECT_ID"],
    )
    config["migration_environment"].update(
        SUPABASE_URL=source["SUPABASE_URL"],
        SUPABASE_KEY=source["SUPABASE_SERVICE_ROLE_KEY"],
    )
    if source.get("PGOPTIONS"):
        config["migration_environment"]["PGOPTIONS"] = source["PGOPTIONS"]
    directory = Path(source["RUNNER_TEMP"]) / "puppyone-release-private"
    directory.mkdir(mode=0o700)
    config["private_artifacts"] = str(directory / "diagnostics")
    destination = directory / "configuration.json"
    descriptor = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w") as output:
        json.dump(config, output)
    return destination


if __name__ == "__main__":
    try:
        prepare(dict(os.environ))
    except (ValueError, TypeError, KeyError, OSError, AttributeError) as error:
        # JSON parser errors and unexpected exception messages may contain
        # private configuration. Never print them to the workflow log.
        raise SystemExit(
            f"Release configuration invalid ({type(error).__name__}); check environment secrets"
        ) from None
    print("Protected release configuration prepared")
