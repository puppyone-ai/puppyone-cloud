from typing import get_type_hints
from uuid import UUID

import pytest
from pydantic import TypeAdapter, ValidationError

from src.configuration.devices import DevicesSettings
from src.platform.hosts.rollout import disabled_for, project_catalog, settings


@pytest.mark.parametrize("bad", [{"screen": 101}, {"exec": -1}, {"files": True}, {"typo": 0}])
def test_invalid_policy_fails_at_load(bad):
    config = TypeAdapter(get_type_hints(DevicesSettings, include_extras=True)["HOST_CLIENT_ROLLOUT"])
    with pytest.raises(ValidationError):
        config.validate_python(bad)


def test_rollout_is_stable_monotonic_and_shared_by_clients(monkeypatch):
    owners = [str(UUID(int=n)) for n in range(150)]
    def enabled(percent):
        monkeypatch.setattr(settings, "HOST_CLIENT_ROLLOUT", {"screen": percent})
        return {owner for owner in owners if "screen" not in disabled_for(owner)}
    assert enabled(0) < enabled(10) < enabled(50) < enabled(100) == set(owners)
    assert disabled_for(owners[0]) == frozenset()


def test_personal_rollout_only_removes_capabilities():
    row = {"id": "pc", "exec_grant": "token",
           "folders": [{"capabilities": ["folder.read", "folder.agent", "folder.git"]}]}
    cloud = {**row, "managed_by": "cloud"}
    assert project_catalog([row], frozenset()) == [row]
    for disabled in ({"exec", "agent", "terminal"}, {"files", "screen"}):
        actual, untouched = project_catalog([row, cloud], frozenset(disabled))
        assert untouched == cloud and actual["client_disabled"] == sorted(disabled)
        if "files" in disabled:
            assert not actual["folders"]
        else:
            assert "exec_grant" not in actual
            assert actual["folders"][0]["capabilities"] == ["folder.read", "folder.git"]
    assert "folder.agent" in row["folders"][0]["capabilities"] and "exec_grant" in row


@pytest.mark.parametrize(("module", "field"), [
    ("exec", "exec_grant"), ("exec", "exec_folder_id"), ("files", "read_folder_id"),
    ("terminal", "exec_folder_id"), ("files", "exec_folder_id"),
])
def test_scoped_certificate_cannot_outlive_rollout(monkeypatch, module, field):
    from types import SimpleNamespace
    from unittest.mock import Mock
    from fastapi import HTTPException
    from src.platform.hosts import router

    monkeypatch.setattr(settings, "HOST_CLIENT_ROLLOUT", {module: 0})
    issue = Mock()
    monkeypatch.setattr(router, "host_ssh_authority", issue)
    body = router.HostSshCertificateRequest(public_key="p" * 72, **{field: UUID(int=1)})
    with pytest.raises(HTTPException) as denied:
        router.ssh_certificate(
            UUID(int=2), body, SimpleNamespace(headers={}), SimpleNamespace(user_id=str(UUID(int=3))), Mock()
        )
    assert denied.value.status_code == 403
    issue.assert_not_called()
