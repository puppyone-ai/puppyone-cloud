import json
import sys
from unittest.mock import MagicMock

import pytest

from src.platform.sandbox.providers.daytona import probe


@pytest.mark.parametrize("argv,key", [(["probe"], ""), (["probe", "unexpected"], "unused")])
def test_no_network_when_missing_config_or_exposing_key_in_argv(monkeypatch, capsys, argv, key):
    monkeypatch.setattr(sys, "argv", argv)
    monkeypatch.setenv("DAYTONA_API_KEY", key)
    assert probe.main() == 2
    output = capsys.readouterr()
    assert not output.out and "unexpected" not in output.err


def test_inventory_does_not_imply_allocation_permission(monkeypatch, capsys):
    from src.platform.sandbox.providers.daytona import client

    monkeypatch.setattr(sys, "argv", ["probe"])
    monkeypatch.setenv("DAYTONA_API_KEY", "test-only-placeholder")
    factory = MagicMock()
    mock = factory.return_value.__enter__.return_value
    mock.probe_windows.return_value = {
        "windows_regions": ["us"],
        "snapshots": {"windows-medium": "active"},
    }
    monkeypatch.setattr(client, "DaytonaClient", factory)
    assert probe.main() == 0
    result = capsys.readouterr()
    assert "test-only-placeholder" not in result.out + result.err
    assert not json.loads(result.out)["allocation_verified"]
    mock.probe_windows.assert_called_once_with()
    assert len(mock.method_calls) == 1


def test_probe_never_prints_configuration_errors(monkeypatch, capsys):
    from src.platform.sandbox.providers.daytona import client

    monkeypatch.setattr(sys, "argv", ["probe"])
    monkeypatch.setenv("DAYTONA_API_KEY", "test-only-placeholder")
    monkeypatch.setattr(
        client, "DaytonaClient", MagicMock(side_effect=ValueError("test-only-placeholder"))
    )
    assert probe.main() == 2
    result = capsys.readouterr()
    assert not result.out and "test-only-placeholder" not in result.err
