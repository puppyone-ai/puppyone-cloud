"""Publish the unified Sprites 2 sandbox OCI image, pre-pull it, and pin on Railway.

Steps, each idempotent:
1. Validate ``/opt/puppyone-agent/runtime-manifest.json`` inside ``--image`` against
   ``runtime_contract.py`` and ``sandbox-profiles.json``.
2. Tag and push ``<registry-repo>:build-<build_id>`` (reusing an existing tag if
   already published) and resolve the immutable ``<registry-repo>@sha256:...``.
3. When ``--prepull`` is enabled and ``CLOUD_AGENT_SPRITES_V2_TOKEN`` is set, create
   one disposable smoke Sprite in the Sprites 2 org so the platform pre-caches
   the OCI image before user allocations hit it, then delete the smoke Sprite.
4. Pin ``CLOUD_AGENT_SPRITES_IMAGE`` on configured Railway services with
   ``skipDeploys: true``.

Standard library only; no secrets are printed.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import time
import urllib.error
import urllib.request
from uuid import uuid4

from sandbox_image_release import (
    Railway,
    ReleaseError,
    check_manifest,
    expected_contract,
    pin_all,
    publish,
    read_manifest,
)

SPRITES_API = "https://api.sprites.dev"
SPRITES_IMAGE_VARIABLE = "CLOUD_AGENT_SPRITES_IMAGE"


def _sprites_request(
    method: str,
    path: str,
    *,
    token: str,
    api_version: str,
    payload: dict | None = None,
    opener=urllib.request.urlopen,
    timeout: int = 300,
) -> dict | None:
    headers = {
        "Authorization": f"Bearer {token}",
        "User-Agent": "puppyone-sprites-image-release",
    }
    if api_version:
        headers["Sprites-Api-Version"] = api_version
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(SPRITES_API + path, data=data, headers=headers, method=method)
    try:
        with opener(req, timeout=timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        if method == "DELETE" and exc.code == 404:
            return None
        raise ReleaseError(f"Sprites API {method} {path} failed with HTTP {exc.code}") from exc
    if not raw:
        return None
    text = raw.decode("utf-8", errors="replace").strip()
    if not text:
        return None
    if "\n" in text:
        events = [json.loads(line) for line in text.splitlines() if line.strip()]
        for event in events:
            if isinstance(event, dict) and (event.get("type") == "error" or event.get("error")):
                raise ReleaseError("Sprites pre-pull smoke failed in NDJSON stream")
        return {"events": len(events)}
    parsed = json.loads(text)
    if isinstance(parsed, dict) and (parsed.get("type") == "error" or parsed.get("error")):
        raise ReleaseError("Sprites pre-pull smoke failed in NDJSON stream")
    return parsed


def prepull_image(
    reference: str,
    *,
    token: str,
    api_version: str = "2026-12-01",
    image_auth: str = "",
    opener=urllib.request.urlopen,
) -> dict:
    """Create and immediately remove a disposable smoke Sprite to warm the org image cache."""
    smoke_name = f"pw-smoke-{uuid4().hex[:16]}"
    config: dict = {
        "image_url": reference,
        "max_cpus": 1,
        "max_ram_gb": 1,
        "max_disk_gb": 20,
        "ephemeral_disk": True,
    }
    if image_auth.strip():
        config["image_auth"] = image_auth.strip()
    started = time.monotonic()
    try:
        _sprites_request(
            "POST",
            "/v1/sprites",
            token=token,
            api_version=api_version,
            payload={
                "name": smoke_name,
                "labels": ["puppyone", "puppyone-smoke"],
                "config": config,
                "start": True,
                "url_settings": {"auth": "sprite"},
            },
            opener=opener,
            timeout=600,
        )
        return {
            "state": "warmed",
            "smoke_sprite": smoke_name,
            "elapsed_s": round(time.monotonic() - started, 2),
        }
    finally:
        with contextlib.suppress(Exception):
            _sprites_request(
                "DELETE",
                f"/v1/sprites/{smoke_name}",
                token=token,
                api_version=api_version,
                opener=opener,
                timeout=60,
            )


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--image", required=True, help="locally built unified sandbox image")
    parser.add_argument(
        "--registry-repo",
        required=True,
        help="OCI repository (for example ghcr.io/puppyone-ai/puppyone-sandbox)",
    )
    parser.add_argument(
        "--prepull",
        action="store_true",
        help="warm the Sprites 2 org image cache using a disposable smoke Sprite",
    )
    parser.add_argument("--summary", default=os.environ.get("GITHUB_STEP_SUMMARY"))
    args = parser.parse_args(argv)

    contract = expected_contract()
    build_id = check_manifest(read_manifest(args.image), contract, "base")
    reference, pushed = publish(args.image, args.registry_repo.rstrip("/"), build_id)

    prepull = {"state": "skipped"}
    sprites_token = os.environ.get("CLOUD_AGENT_SPRITES_V2_TOKEN", "").strip()
    if args.prepull:
        org = os.environ.get("CLOUD_AGENT_SPRITES_V2_ORG", "").strip()
        if not sprites_token or not org:
            raise ReleaseError("Pre-pull requires a Sprites 2 token and target organization")
        listing = _sprites_request(
            "GET", "/v1/sprites?max_results=1", token=sprites_token,
            api_version=os.environ.get("CLOUD_AGENT_SPRITES_API_VERSION", "2026-12-01"),
        ) or {}
        if ((listing.get("org") or {}).get("name") or listing.get("name")) != org:
            raise ReleaseError("Unexpected Sprites 2 organization")
        prepull = prepull_image(
            reference,
            token=sprites_token,
            api_version=os.environ.get("CLOUD_AGENT_SPRITES_API_VERSION", "2026-12-01"),
            image_auth=os.environ.get("CLOUD_AGENT_SPRITES_IMAGE_AUTH", ""),
        )

    railway_token = os.environ.get("RAILWAY_TOKEN", "").strip()
    services = [
        s.strip()
        for s in os.environ.get("RAILWAY_SANDBOX_IMAGE_SERVICES", "").split(",")
        if s.strip()
    ]
    railway = None
    if railway_token and services:
        railway = Railway(
            railway_token,
            os.environ["RAILWAY_PROJECT_ID"],
            os.environ["RAILWAY_ENVIRONMENT_ID"],
            variable=SPRITES_IMAGE_VARIABLE,
        )
    pins = pin_all(railway, services, reference, same_repository=True)
    if railway and set(pins["services"]) != set(services):
        raise ReleaseError("A workspace service does not use the configured Sprites repository")
    report = {
        "provider": "sprites",
        "build_id": build_id,
        "image": reference,
        "pushed": pushed,
        "prepull": prepull,
        "pin": pins,
    }
    print(json.dumps(report, indent=2))
    if args.summary:
        lines = [
            "### Sprites 2 unified sandbox image",
            f"- build `{build_id[:16]}`",
            f"- `{reference}` ({'pushed' if pushed else 'already published'})",
            f"- pre-pull: `{prepull['state']}`",
            f"- pin: `{pins['state']}`",
        ]
        with open(args.summary, "a", encoding="utf-8") as output:
            output.write("\n".join(lines) + "\n")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except ReleaseError as error:
        print(f"error: {error}")
        raise SystemExit(1) from None
