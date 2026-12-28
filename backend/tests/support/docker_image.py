"""Check only when a selected test actually needs a local Docker image."""

import os
import subprocess

import pytest


def require_docker_image(image: str) -> None:
    # A present CLI can still point at a stopped or unresponsive daemon.
    # Inspect the local image directly. Do not start Docker or pull a tag.
    try:
        probe = subprocess.run(
            ["docker", "image", "inspect", image],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=15,
        )
    except subprocess.TimeoutExpired:
        reason = "Docker did not respond to image inspection within 15 seconds"
    except OSError as exc:
        reason = f"Docker CLI unavailable: {exc.strerror}"
    else:
        if probe.returncode == 0:
            return
        reason = f"Docker daemon or local image unavailable: {image}"

    if os.environ.get("PUPPYONE_E2E_REQUIRE_DOCKER") == "1":
        pytest.fail(reason)
    pytest.skip(reason)
