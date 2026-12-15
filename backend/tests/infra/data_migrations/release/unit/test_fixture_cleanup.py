"""Only the per-run disposable computer can be removed by the release client."""

from unittest.mock import Mock, call

import pytest

from src.infra.data_migrations.release.acceptance import remove_fixture

DEVICE = "aaaa1111-2222-4333-8444-aaaaaaaaaaaa"
HOST = {"project_id": "p", "host_device_id": DEVICE, "workbench_kind": "project_host"}
LOOKUP = call("GET", "/projects/p/agent-compute")
REVOKE = call("DELETE", f"/hosts/devices/{DEVICE}")
REMOVE = call("DELETE", "/projects/p")


@pytest.mark.parametrize("kind", ["project_host", "personal_agent"])
def test_fixture_releases_exact_bound_device_before_deleting_project(kind):
    api = Mock(
        side_effect=[{"personal_agent": {**HOST, "workbench_kind": kind}}, {"revoked": True}, {}]
    )
    remove_fixture(api, "p", require_host=True)
    assert api.call_args_list == [LOOKUP, REVOKE, REMOVE]


@pytest.mark.parametrize(
    "bad",
    [
        {"project_id": "other"},
        {"workbench_kind": "personal_device"},
        {"host_device_id": "../something"},
    ],
)
def test_invalid_binding_cannot_revoke_or_delete(bad):
    api = Mock(return_value={"personal_agent": {**HOST, **bad}})
    with pytest.raises((RuntimeError, ValueError)):
        remove_fixture(api, "p")
    assert api.call_args_list == [LOOKUP]


def test_missing_host_allowed_only_for_incomplete_startup():
    api = Mock(return_value={"personal_agent": None})
    with pytest.raises(RuntimeError, match="binding is missing"):
        remove_fixture(api, "p", require_host=True)
    assert api.call_args_list == [LOOKUP]
    remove_fixture(api, "p")
    assert api.call_args_list[-2:] == [LOOKUP, REMOVE]


def test_failed_revoke_keeps_project_discoverable_for_next_run():
    api = Mock(
        side_effect=[{"personal_agent": HOST}, {"revoked": False}, {"devices": [{"id": DEVICE}]}]
    )
    with pytest.raises(RuntimeError, match="revocation"):
        remove_fixture(api, "p")
    assert api.call_args_list == [LOOKUP, REVOKE, call("GET", "/hosts")]


def test_retry_after_lost_revoke_response_checks_the_active_catalog():
    api = Mock(
        side_effect=[
            {"personal_agent": HOST},
            {"revoked": False},
            {"devices": [{"id": "another"}]},
            {},
        ]
    )
    remove_fixture(api, "p")
    assert api.call_args_list == [LOOKUP, REVOKE, call("GET", "/hosts"), REMOVE]
