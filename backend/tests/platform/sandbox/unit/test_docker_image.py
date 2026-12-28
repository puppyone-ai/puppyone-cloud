"""Docker availability is optional locally and mandatory in the image CI job."""

import subprocess
from unittest.mock import patch

import pytest

from tests.support.docker_image import require_docker_image


@pytest.mark.parametrize("required", [False, True])
@pytest.mark.parametrize(
    "failure",
    [None, FileNotFoundError(2, "Docker not installed"), subprocess.TimeoutExpired("docker", 15)],
)
def test_missing_image_daemon_or_cli(monkeypatch, required, failure):
    monkeypatch.setenv("PUPPYONE_E2E_REQUIRE_DOCKER", "1" if required else "0")
    expected = pytest.fail.Exception if required else pytest.skip.Exception
    with patch("subprocess.run", side_effect=failure) as probe:
        probe.return_value.returncode = 1
        with pytest.raises(expected, match="Docker"):
            require_docker_image("local-test")
        assert probe.call_count == 1
        assert probe.call_args.kwargs["timeout"] == 15


def test_image_preflight_inspects_without_starting_or_pulling(monkeypatch):
    monkeypatch.setenv("PUPPYONE_E2E_REQUIRE_DOCKER", "1")
    with patch("subprocess.run") as probe:
        probe.return_value.returncode = 0
        require_docker_image("local-test")
        assert probe.call_count == 1
        assert probe.call_args.args[0] == ["docker", "image", "inspect", "local-test"]
