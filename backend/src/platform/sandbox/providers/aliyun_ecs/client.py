"""Typed ECS lifecycle and Cloud Assistant calls, shared by the provider and ``bake.py``.

Every call goes through one injected ``call(action, **fields)`` (``api.ecs_call``).
"""

import base64
import re
import time
from collections.abc import Callable

from src.platform.sandbox.platforms.windows_bootstrap import SCREEN_UDP_PORTS

DATA = r"C:\ProgramData\PuppyOne"
POLL_SECONDS = 3
MAX_POLL_FAILURES = 5
_FINISHED = {"Finished", "Failed", "Stopped", "Timeout", "PartialFailed", "Invalid"}
_INSTANCE = re.compile(r"i-[a-z0-9]{8,40}")
_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{1,127}")
# Alibaba reports Pending, Running, Starting, Stopping and Stopped.
_STATES = {"Pending", "Running", "Starting", "Stopping", "Stopped"}


class StageFailed(RuntimeError):
    pass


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
    def __init__(self, call: Callable[..., dict]) -> None:
        self._call = call

    def state(self, instance_id: str) -> str | None:
        """None means the instance no longer exists; anything else is the provider's state."""
        found = self._call("DescribeInstances", InstanceIds=f'["{_instance(instance_id)}"]')
        rows = found["Instances"]["Instance"]
        if not rows:
            return None
        state = rows[0].get("Status")
        if state not in _STATES:
            raise RuntimeError("Unexpected ECS instance state")
        return state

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


class Remote:
    """Runs one PowerShell script as SYSTEM through Cloud Assistant and returns its output."""

    def __init__(self, call: Callable[..., dict], instance: str, sleep=time.sleep) -> None:
        self.call, self.instance, self.sleep = call, _instance(instance), sleep

    def run(self, script: str, *, timeout: int = 600) -> str:
        encoded = base64.b64encode(script.encode()).decode()
        if len(encoded) > 24 * 1024:
            raise ValueError("Cloud Assistant command is too large")
        started = self.call(
            "RunCommand",
            Type="RunPowerShellScript",
            ContentEncoding="Base64",
            CommandContent=encoded,
            Timeout=timeout,
            **{"InstanceId.1": self.instance},
        )
        invoke = started["InvokeId"]
        failures = 0
        for _ in range(timeout // POLL_SECONDS + 20):
            try:
                rows = self.call(
                    "DescribeInvocationResults", InvokeId=invoke, InstanceId=self.instance
                )
            except RuntimeError:
                # A read-only poll may fail while the guest is busy; the command itself is
                # never re-sent, so a few transient errors are safe to ride out.
                failures += 1
                if failures > MAX_POLL_FAILURES:
                    raise
                self.sleep(POLL_SECONDS)
                continue
            failures = 0
            rows = rows["Invocation"]["InvocationResults"]["InvocationResult"]
            if rows and rows[0].get("InvokeRecordStatus") in _FINISHED:
                row = rows[0]
                output = base64.b64decode(row.get("Output") or "").decode("utf-8", "replace")
                if row["InvokeRecordStatus"] != "Finished" or row.get("ExitCode") != 0:
                    raise StageFailed(
                        f"{row['InvokeRecordStatus']} exit={row.get('ExitCode')}: {output[-600:]}"
                    )
                return output
            self.sleep(POLL_SECONDS)
        raise StageFailed("Cloud Assistant command did not finish")


def wait_for_agent(
    call: Callable[..., dict], instance: str, *, sleep=time.sleep, attempts: int = 60
) -> None:
    """A new instance is usable once Alibaba's Cloud Assistant reports in."""
    for _ in range(attempts):
        rows = call("DescribeCloudAssistantStatus", **{"InstanceId.1": instance})
        rows = rows["InstanceCloudAssistantStatusSet"]["InstanceCloudAssistantStatus"]
        if rows and rows[0].get("CloudAssistantStatus") == "true":
            return
        sleep(10)
    raise StageFailed("Cloud Assistant did not come online")


def wait_for_state(
    client: EcsClient, instance: str, wanted: str, *, sleep=time.sleep, attempts: int = 60
) -> None:
    for _ in range(attempts):
        if client.state(instance) == wanted:
            return
        sleep(10)
    raise StageFailed(f"Instance did not reach {wanted}")
