"""A cloud computer's status names its PuppyOne Host (ADR-025 decision A).

Every new cloud computer runs a Host that enrolls itself as a device of the
computer's owner (``cloud_workbenches.host_device_id``). The owner's clients
reach the computer's Agents through that device, like any other computer of
theirs, so its status says which device it is once it has enrolled.
"""

from uuid import uuid4

from src.platform.access.adapters.api.workbench_router import public_personal_agent


def _row(**extra):
    return {
        "id": str(uuid4()),
        "generation": str(uuid4()),
        "user_id": "user-alice",
        "project_id": "proj-1",
        "is_default": False,
        "workbench_kind": "personal_agent",
        "collaboration_mode": "fly_host_export",
        "host_workbench_id": str(uuid4()),
        "internet_access": True,
        "state": "running",
        "target_ref": "refs/heads/workspace",
        "binding": {"provider": "sprites_v2", "profile": "personal_agent"},
        "resource": None,
        **extra,
    }


def test_a_cloud_computer_names_its_host_once_it_has_enrolled():
    assert public_personal_agent(_row())["host_device_id"] is None
    device = str(uuid4())
    assert public_personal_agent(_row(host_device_id=device))["host_device_id"] == device
