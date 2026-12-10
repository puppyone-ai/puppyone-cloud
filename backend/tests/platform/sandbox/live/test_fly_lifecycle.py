"""Live Fly Cloud Computer lifecycle test: create -> connect -> write/read -> delete.

Production creates Cloud Computers on Fly while staging uses Sprites. This live
test exercises the real ``FlyRuntimeProvider`` path against Fly Machines so
regressions in Fly provisioning, SSH readiness, or volume cleanup are caught
nightly before production deploys.

Required environment variables (configured in GitHub Environment ``sandbox-live``):
  - ``FLY_LIVE_TEST_TOKEN`` (or ``CLOUD_AGENT_FLY_TOKEN``): dedicated Fly test org/app token
  - ``FLY_LIVE_TEST_APP`` (or ``CLOUD_AGENT_FLY_APP``): dedicated Fly test app name
  - ``FLY_LIVE_TEST_IMAGE`` (or ``CLOUD_AGENT_FLY_IMAGE``): digest-pinned Fly worker image (``...@sha256:...``)
Optional:
  - ``FLY_LIVE_TEST_REGION`` (default: ``sin``)
  - ``CLOUD_AGENT_FLY_CLI`` (default: ``fly``)
"""

from __future__ import annotations

import os
import shutil

import pytest

from src.config import settings
from src.platform.sandbox.providers.fly.provider import FlyRuntimeProvider
from tests.platform.sandbox.fly_lifecycle_support import run_fly_lifecycle


def _live_fly_env() -> dict[str, str]:
    return {
        "token": (os.environ.get("FLY_LIVE_TEST_TOKEN") or os.environ.get("CLOUD_AGENT_FLY_TOKEN") or "").strip(),
        "app": (os.environ.get("FLY_LIVE_TEST_APP") or os.environ.get("CLOUD_AGENT_FLY_APP") or "").strip(),
        "image": (os.environ.get("FLY_LIVE_TEST_IMAGE") or os.environ.get("CLOUD_AGENT_FLY_IMAGE") or "").strip(),
        "region": (os.environ.get("FLY_LIVE_TEST_REGION") or settings.CLOUD_AGENT_FLY_REGION or "sin").strip(),
        "cli": (os.environ.get("CLOUD_AGENT_FLY_CLI") or settings.CLOUD_AGENT_FLY_CLI or "fly").strip(),
    }


def _skip_reason() -> str | None:
    env = _live_fly_env()
    missing = [
        label
        for key, label in (
            ("token", "FLY_LIVE_TEST_TOKEN"),
            ("app", "FLY_LIVE_TEST_APP"),
            ("image", "FLY_LIVE_TEST_IMAGE"),
        )
        if not env[key]
    ]
    if missing:
        return (
            "Fly live lifecycle test skipped: configure "
            + ", ".join(missing)
            + " in the sandbox-live environment to run against real Fly Machines."
        )
    if not shutil.which(env["cli"]):
        return f"Fly live lifecycle test skipped: flyctl binary {env['cli']!r} not installed."
    return None


_SKIP_REASON = _skip_reason()

pytestmark = [
    pytest.mark.live,
    pytest.mark.e2e,
    pytest.mark.network,
    pytest.mark.asyncio,
    pytest.mark.skipif(_SKIP_REASON is not None, reason=_SKIP_REASON or ""),
]


async def test_fly_cloud_computer_create_connect_write_read_delete(monkeypatch: pytest.MonkeyPatch):
    env = _live_fly_env()
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_TOKEN", env["token"])
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_APP", env["app"])
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_IMAGE", env["image"])
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_REGION", env["region"])
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_CLI", env["cli"])
    monkeypatch.setattr(settings, "CLOUD_AGENT_FLY_ORG", "")

    provider = FlyRuntimeProvider()
    provider.validate(env["image"])
    await provider.preflight(env["image"])

    receipt = await run_fly_lifecycle(
        provider,
        artifact=env["image"],
        region=env["region"],
    )
    assert receipt["created"] is True
    assert receipt["connected"] is True
    assert receipt["file_round_trip"] is True
    assert receipt["deleted"] is True
