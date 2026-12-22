"""Typed ECS lifecycle calls shared by the evaluation tool and the future runtime provider.

Every call goes through one injected ``call(action, **fields)`` so credentials stay in the
local Alibaba Cloud CLI profile and never reach this process or a guest.
"""

import re
from collections.abc import Callable

from src.platform.sandbox.platforms.windows_bootstrap import SCREEN_UDP_PORTS

from . import trial

_INSTANCE = re.compile(r"i-[a-z0-9]{8,40}")
_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{1,127}")
# Alibaba reports Pending, Running, Starting, Stopping and Stopped.
_STATES = {"Pending", "Running", "Starting", "Stopping", "Stopped"}


def require_isolated_group(rules: dict) -> None:
    """Members never reach each other, and the only way in is the screen's UDP ports."""
    screen = "{}/{}".format(*SCREEN_UDP_PORTS)
    inbound = [r for r in rules["Permissions"]["Permission"] if r.get("Direction") != "egress"]
    if rules.get("InnerAccessPolicy") != "Drop" or any(
        (rule.get("IpProtocol", "").lower(), rule.get("PortRange")) != ("udp", screen)
        for rule in inbound
    ):
        raise ValueError(
            f"The ECS security group must isolate its members and allow only UDP {screen} in"
        )


def _instance(value: str) -> str:
    if not isinstance(value, str) or not _INSTANCE.fullmatch(value):
        raise ValueError("Invalid ECS instance id")
    return value


class EcsClient:
    def __init__(self, call: Callable[..., dict] = trial.request) -> None:
        self._call = call

    def get(self, instance_id: str) -> dict[str, str] | None:
        """None means the instance no longer exists; anything else is the provider's state."""
        instance_id = _instance(instance_id)
        found = self._call("DescribeInstances", InstanceIds=f'["{instance_id}"]')
        rows = found["Instances"]["Instance"]
        if not rows:
            return None
        state = rows[0].get("Status")
        if state not in _STATES:
            raise RuntimeError("Unexpected ECS instance state")
        return {
            "id": instance_id,
            "state": state,
            "release_time": rows[0].get("AutoReleaseTime", ""),
        }

    def find(self, name: str) -> list[str]:
        """Reconcile after a timed-out purchase: never buy again before looking."""
        if not _NAME.fullmatch(name):
            raise ValueError("Invalid ECS instance name")
        found = self._call("DescribeInstances", InstanceName=name)
        return [row["InstanceId"] for row in found["Instances"]["Instance"]]

    def start(self, instance_id: str) -> None:
        self._call("StartInstance", InstanceId=_instance(instance_id))

    def stop(self, instance_id: str, *, keep_billing: bool = False) -> None:
        """Stop and, unless asked otherwise, stop compute billing (the disk is still billed)."""
        fields = {"InstanceId": _instance(instance_id)}
        if not keep_billing:
            fields["StoppedMode"] = "StopCharging"
        self._call("StopInstance", **fields)

    def delete(self, instance_id: str) -> None:
        self._call("DeleteInstance", InstanceId=_instance(instance_id), Force="true")
