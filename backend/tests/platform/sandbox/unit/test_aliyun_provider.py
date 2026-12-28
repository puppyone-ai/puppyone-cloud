import base64
import json
from types import SimpleNamespace

import pytest

from src.config import settings
from src.platform.sandbox import (
    ComputerRequest,
    offered_platforms,
    row_capabilities,
    select_computer,
    validate_settings,
)
from src.platform.sandbox.errors import WorkerDisconnected, WorkerLost
from src.platform.sandbox.providers.aliyun_ecs import AliyunEcsProvider, api
from src.platform.sandbox.providers.aliyun_ecs.api import ecs_call, signed_params
from src.platform.workspace.lifecycle import requested_platform

IMAGE, INSTANCE = "m-j6c0000000000000", "i-j6c0000000000000"
SID = "S-1-5-21-1-2-3-1001"


class Ecs:
    def __init__(self, *, inner="Drop", rules=()):
        self.rows, self.calls, self.scripts = [], [], []
        self.inner, self.rules = inner, list(rules)

    def __call__(self, action, **fields):
        self.calls.append((action, fields))
        if action == "DescribeInstances":
            wanted = fields.get("InstanceName")
            rows = [r for r in self.rows if not wanted or r["InstanceName"] == wanted]
            return {"Instances": {"Instance": rows}, "TotalCount": len(rows)}
        if action == "RunInstances":
            self.rows.append(
                {
                    "InstanceId": INSTANCE,
                    "InstanceName": fields["InstanceName"],
                    "Status": "Running",
                }
            )
            return {"InstanceIdSets": {"InstanceIdSet": [INSTANCE]}}
        if action in {"StartInstance", "StopInstance"}:
            self.rows[0]["Status"] = "Running" if action == "StartInstance" else "Stopped"
        if action == "DeleteInstance":
            self.rows.clear()
        if action == "DescribeCloudAssistantStatus":
            row = {"CloudAssistantStatus": "true"}
            return {"InstanceCloudAssistantStatusSet": {"InstanceCloudAssistantStatus": [row]}}
        if action == "RunCommand":
            self.scripts.append(base64.b64decode(fields["CommandContent"]).decode())
            return {"InvokeId": "t-1"}
        if action == "DescribeInvocationResults":
            row = {"InvokeRecordStatus": "Finished", "ExitCode": 0}
            row["Output"] = base64.b64encode(f"{SID}\n".encode()).decode()
            return {"Invocation": {"InvocationResults": {"InvocationResult": [row]}}}
        if action == "DescribeImages":
            return {"Images": {"Image": [{}]}}
        if action == "DescribeSecurityGroupAttribute":
            return {"InnerAccessPolicy": self.inner, "Permissions": {"Permission": self.rules}}
        return {}

    def count(self, action):
        return sum(name == action for name, _ in self.calls)


@pytest.fixture(autouse=True)
def network(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_ALIYUN_ECS_IMAGE", IMAGE)
    monkeypatch.setattr(settings, "CLOUD_AGENT_ALIYUN_ECS_VSWITCH", "vsw-1")
    monkeypatch.setattr(settings, "CLOUD_AGENT_ALIYUN_ECS_SECURITY_GROUP", "sg-1")


def host():
    return SimpleNamespace(
        artifact=IMAGE,
        workbench_kind="project_host",
        sandbox_features=("desktop", "puppyone_host"),
        tunnel_boot_env={"PUPPYONE_TUNNEL_TOKEN": "p1ct1.boot"},
        resource={
            "provider": "aliyun_ecs",
            "resource_id": "puppyone-agent-1",
            "session_id": "11111111-1111-4111-8111-111111111111",
            "allocation_pending": True,
        },
    )


def decoded(script):
    payload = script.split("FromBase64String('")[1].split("'")[0]
    return base64.b64decode(payload).decode()


async def test_allocate_starts_one_isolated_computer_and_hands_it_its_settings():
    ecs, one = Ecs(), host()
    await AliyunEcsProvider(ecs).allocate(one)
    fields = next(f for name, f in ecs.calls if name == "RunInstances")
    assert fields["ImageId"] == IMAGE and fields["ClientToken"] == one.resource["session_id"]
    assert one.resource["instance_id"] == INSTANCE and one.resource["desktop_sid"] == SID
    assert one.resource["allocation_pending"] is False
    assert "unattended-desktop.ps1" in ecs.scripts[0]  # the image's password is never kept
    machine = json.loads(decoded(ecs.scripts[1]))
    assert machine["PUPPYONE_TUNNEL_TOKEN"] == "p1ct1.boot"
    assert "p1ct1.boot" not in ecs.scripts[1] and "p1ct1.boot" not in json.dumps(one.resource)


async def test_a_lost_create_reply_is_adopted_not_bought_twice():
    ecs, one = Ecs(), host()
    provider = AliyunEcsProvider(ecs)
    await provider.allocate(one)
    again = host()
    [found] = await provider.resolve(again.resource)
    assert found["instance_id"] == INSTANCE
    await provider.allocate(again)
    assert ecs.count("RunInstances") == 1


async def test_pause_stops_billing_and_resume_reconnects_the_same_disk():
    ecs, one = Ecs(), host()
    provider = AliyunEcsProvider(ecs)
    await provider.allocate(one)
    receipt = await provider.pause_resource(one)
    assert receipt.files_retained and not receipt.processes_retained
    stop = next(f for name, f in ecs.calls if name == "StopInstance")
    assert stop["StoppedMode"] == "StopCharging"
    with pytest.raises(WorkerDisconnected):
        await provider.running_connection(one)
    await provider.resume(one)
    assert ecs.count("StartInstance") == 1 and ecs.count("RunInstances") == 1
    await provider.running_connection(one)


async def test_destroy_is_idempotent_and_a_missing_computer_is_lost():
    ecs, one = Ecs(), host()
    provider = AliyunEcsProvider(ecs)
    await provider.allocate(one)
    await provider.destroy_workspace(one.resource)
    await provider.destroy_workspace(one.resource)
    assert ecs.count("DeleteInstance") == 1
    with pytest.raises(WorkerLost):
        await provider.running_connection(one)


async def test_a_computer_stays_in_its_region_after_the_deployment_moves(monkeypatch):
    regions = {"cn-hongkong": Ecs(), "ap-southeast-1": Ecs()}
    monkeypatch.setattr(
        "src.platform.sandbox.providers.aliyun_ecs.provider.ecs_call",
        lambda region=None: regions[region or settings.CLOUD_AGENT_ALIYUN_ECS_REGION],
    )
    monkeypatch.setattr(settings, "CLOUD_AGENT_ALIYUN_ECS_REGION", "cn-hongkong")
    provider, one = AliyunEcsProvider(), host()
    provider.initialize(one)
    await provider.allocate(one)
    await provider.pause_resource(one)

    monkeypatch.setattr(settings, "CLOUD_AGENT_ALIYUN_ECS_REGION", "ap-southeast-1")
    await provider.resume(one)
    await provider.run_layers(one, ["host-enrollment"], stdin="{}")
    assert len(await provider.resolve({**one.resource, "allocation_pending": True})) == 1
    await provider.destroy_workspace(one.resource)
    assert regions["cn-hongkong"].count("DeleteInstance") == 1
    assert not regions["ap-southeast-1"].calls

    new = host()
    provider.initialize(new)
    await provider.allocate(new)
    assert regions["ap-southeast-1"].count("RunInstances") == 1


@pytest.mark.parametrize("ecs", [Ecs(inner="Accept"), Ecs(rules=[{"PortRange": "3389/3389"}])])
async def test_a_network_that_lets_computers_reach_each_other_is_refused(ecs):
    with pytest.raises(ValueError, match="isolate"):
        await AliyunEcsProvider(ecs).preflight(IMAGE)
    await AliyunEcsProvider(Ecs()).preflight(IMAGE)
    screen = {"IpProtocol": "UDP", "PortRange": "40000/40100", "Direction": "ingress"}
    await AliyunEcsProvider(Ecs(rules=[screen])).preflight(IMAGE)


async def test_enrollment_code_is_never_in_the_command_line():
    ecs, one = Ecs(), host()
    provider = AliyunEcsProvider(ecs)
    await provider.allocate(one)
    await provider.run_layers(one, ["host-enrollment"], stdin='{"code":"secret-code"}')
    assert "enroll-host.ps1" in ecs.scripts[-1] and "secret-code" not in ecs.scripts[-1]
    assert decoded(ecs.scripts[-1]) == '{"code":"secret-code"}'
    assert ecs.scripts[-1].rstrip().endswith("Start-ScheduledTask -TaskName PuppyOneCloudHost")


def test_signature_matches_an_independent_calculation(monkeypatch):
    import hashlib
    import hmac
    from urllib.parse import quote

    params = signed_params("DescribeRegions", {"A": "x y*~"}, key_id="k", secret="s", region="r")
    signature = params.pop("Signature")
    query = "&".join(
        f"{quote(k, safe='~')}={quote(v, safe='~')}" for k, v in sorted(params.items())
    )
    text = "POST&%2F&" + quote(query, safe="~")
    expected = hmac.new(b"s&", text.encode(), hashlib.sha1).digest()
    assert base64.b64decode(signature) == expected


def test_the_streamer_and_the_firewall_use_the_same_ports():
    from pathlib import Path

    from src.platform.sandbox.platforms.windows_bootstrap import SCREEN_UDP_PORTS

    source = Path("agent-worker/screen/stream/src/peer.rs").read_text()
    assert "SCREEN_UDP_PORTS: (u16, u16) = ({}, {});".format(*SCREEN_UDP_PORTS) in source


def test_credentials_fail_closed(monkeypatch):
    with pytest.raises(ValueError, match="credentials"):
        ecs_call()


def test_only_reads_are_repeated_after_a_dropped_connection(monkeypatch):
    asked = []

    def dropped(args, **_):
        asked.append(args[2])
        assert args[args.index("--RegionId") + 1] == "ap-southeast-1"
        return SimpleNamespace(returncode=1, stdout="", stderr="connection reset")

    monkeypatch.setattr(settings, "APP_ENV", "development")
    monkeypatch.setattr(settings, "CLOUD_AGENT_ALIYUN_ECS_CLI_PROFILE", "test")
    monkeypatch.setattr(api.subprocess, "run", dropped)
    monkeypatch.setattr(api.time, "sleep", lambda _: None)
    for action in ("DescribeInstances", "RunInstances"):
        with pytest.raises(RuntimeError, match=action):
            ecs_call("ap-southeast-1")(action)
    assert asked == ["DescribeInstances"] * 3 + ["RunInstances"]


def test_windows_is_offered_only_where_it_is_configured(monkeypatch):
    assert offered_platforms() == ["linux"]
    monkeypatch.setattr(settings, "CLOUD_AGENT_EXISTING_SANDBOX_PROVIDERS", "aliyun_ecs")
    assert offered_platforms() == ["linux", "windows"]
    monkeypatch.setattr(settings, "CLOUD_AGENT_ALIYUN_ECS_IMAGE", "")
    assert offered_platforms() == ["linux"]


def test_the_chosen_system_decides_before_the_first_start():
    row = {"state": "retired", "binding": None, "sandbox_settings": {"platform": "windows"}}
    assert row_capabilities(row).platforms == {"windows"}
    assert requested_platform(row) == "windows"
    assert requested_platform({"sandbox_settings": {"platform": "linux"}}) is None
    assert validate_settings({"platform": "windows", "desktop": True})
    with pytest.raises(ValueError):
        validate_settings({"platform": "macos"})


def test_a_windows_computer_comes_with_its_screen():
    row = {"is_default": True, "sandbox_settings": {"platform": "windows"}}
    decision = select_computer(
        ComputerRequest(platform="windows", row=row), default_provider_name="sprites_v2"
    )
    assert decision.provider == "aliyun_ecs" and decision.profile.id == "desktop"
    assert "screen_stream" in decision.profile.features
