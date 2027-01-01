"""Verify or publish a Sprites 2 sandbox OCI image for one deployment.

Steps, each idempotent:
1. Validate ``/opt/puppyone-agent/runtime-manifest.json`` inside ``--image`` against
   ``runtime_contract.py`` and ``sandbox-profiles.json``.
2. Tag and push ``<registry-repo>:build-<build_id>`` (reusing an existing tag if
   already published) and resolve the immutable ``<registry-repo>@sha256:...``.
3. When ``--prepull`` is enabled and ``CLOUD_AGENT_SPRITES_V2_TOKEN`` is set, create
   one disposable smoke Sprite in the Sprites 2 org so the platform pre-caches
   the OCI image before user allocations hit it, then delete the smoke Sprite.
4. Refresh only the selected deployment's existing pins with skipDeploys.
   Single uses CLOUD_AGENT_SPRITES_V2_SINGLE_IMAGE. The default remains
   CLOUD_AGENT_SPRITES_IMAGE for split machines.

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
    run,
)

SPRITES_API = "https://api.sprites.dev"
SPRITES_IMAGE_VARIABLE = "CLOUD_AGENT_SPRITES_IMAGE"
SINGLE_IMAGE_VARIABLE = "CLOUD_AGENT_SPRITES_V2_SINGLE_IMAGE"


def verify_image(image: str, deployment: str) -> tuple[str, str]:
    """The legacy desktop target shares the Single profile but has mount services."""
    if deployment == "sprites_v2_isolated":
        return check_manifest(read_manifest(image), expected_contract(), "base"), SPRITES_IMAGE_VARIABLE
    if deployment != "sprites_v2_single":
        raise ReleaseError("Unknown Sprites deployment")
    build_id = check_manifest(read_manifest(image), expected_contract(), "desktop")
    run(
        "docker", "run", "--rm", "--network=none", "--entrypoint", "sh", image, "-ec",
        """
        test "$PUPPYONE_SINGLE_IMAGE" = 1
        cd /opt/puppyone-agent
        test -x /usr/local/bin/puppyone-host-start
        test -x host/bin/puppyone-host
        runuser -u node -- test -w /home/node/.cache
        test ! -e workbench-host-export.mjs
        test ! -e sprites-mount.mjs
        if getent passwd puppyone-export >/dev/null; then exit 1; fi
        node -e "Promise.all(['sprites-init','host-supervisor'].map(n => import('./'+n+'.mjs')))"
        """,
    )
    return build_id, SINGLE_IMAGE_VARIABLE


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
    parser.add_argument("--image", required=True, help="locally built sandbox image")
    parser.add_argument("--deployment", choices=("sprites_v2_isolated", "sprites_v2_single"),
                        default="sprites_v2_isolated")
    parser.add_argument("--verify-only", action="store_true",
                        help="verify the local image without publishing, allocating or pinning")
    parser.add_argument(
        "--registry-repo",
        help="OCI repository (for example ghcr.io/puppyone-ai/puppyone-sandbox)",
    )
    parser.add_argument(
        "--prepull",
        action="store_true",
        help="warm the Sprites 2 org image cache using a disposable smoke Sprite",
    )
    parser.add_argument("--summary", default=os.environ.get("GITHUB_STEP_SUMMARY"))
    args = parser.parse_args(argv)

    if args.verify_only and args.prepull:
        parser.error("--verify-only does not allocate a smoke Sprite")
    if not args.verify_only and not args.registry_repo:
        parser.error("--registry-repo is required when publishing")
    build_id, variable = verify_image(args.image, args.deployment)
    if args.verify_only:
        print(json.dumps({"deployment": args.deployment, "build_id": build_id, "verified": True}))
        return 0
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
            variable=variable,
        )
    pins = pin_all(railway, services, reference, same_repository=True)
    if railway and set(pins["services"]) != set(services):
        raise ReleaseError("A workspace service does not use the configured Sprites repository")
    report = {
        "provider": "sprites",
        "deployment": args.deployment,
        "build_id": build_id,
        "image": reference,
        "pushed": pushed,
        "prepull": prepull,
        "pin": pins,
    }
    print(json.dumps(report, indent=2))
    if args.summary:
        lines = [
            f"### Sprites 2 sandbox image ({args.deployment})",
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
