"""Upgrade the owned application stack without restarting migration services."""

from unittest.mock import Mock

import pytest

from src.infra.data_migrations.release.docker import Docker


@pytest.fixture
def adapter(tmp_path):
    project = "puppyone-install-example"
    release = Docker(
        tmp_path,
        ["docker", "compose", "--project-name", project],
        project=project,
        directory=tmp_path,
        accept=lambda: {},
    )
    release.command = Mock(return_value="")
    return release


def test_start_dependencies_before_api_without_bootstrapping_storage(adapter):
    adapter.deploy("candidate")
    commands = [call.args for call in adapter.command.call_args_list]
    assert all(
        cmd[0] == "up" and "--wait" in cmd and "--no-deps" in cmd for cmd in commands
    )
    assert [cmd[cmd.index("420") + 1 :] for cmd in commands] == [
        ("device-gateway", "mcp"),
        ("upload-worker", "import-worker", "synchronize-worker", "api"),
        ("web",),
    ]


def test_preflight_rejects_incomplete_application_inventory(adapter):
    adapter.command.return_value = "db minio redis api web"
    with pytest.raises(ValueError, match="Incomplete"):
        adapter.preflight("candidate")


def test_quiesce_stops_all_runtime_roles_and_verifies_queues(adapter):
    adapter.command.side_effect = lambda *cmd: "0\n" if cmd[0] == "exec" else ""
    result = adapter.quiesce()
    assert result["queue_drain_verified"]
    calls = [call.args for call in adapter.command.call_args_list]
    assert calls[0][3:] == ("web", "api", "device-gateway", "mcp")
    assert calls[4][3:] == ("upload-worker", "import-worker", "synchronize-worker")
    assert [cmd[-1] for cmd in calls if cmd[0] == "exec"] == [
        "etl", "imports", "synchronize",
    ] * 2


def test_work_arriving_after_shutdown_prevents_release(adapter):
    adapter.command.side_effect = ["", "0", "0", "0", "", "redis", "1"]
    with pytest.raises(RuntimeError, match="arrived"):
        adapter.quiesce()
