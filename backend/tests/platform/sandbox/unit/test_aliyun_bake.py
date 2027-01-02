import base64
import json

import pytest

from src.config import settings
from src.platform.sandbox.providers.aliyun_ecs import bake
from src.platform.sandbox.providers.aliyun_ecs.client import Remote, StageFailed, wait_for_agent

SID, SHA, INSTANCE = "S-1-5-21-1-2-3-1001", "a" * 64, "i-abcdefgh12345678"
BASE = "win2022_21H2_x64_dtc_en-us_40G_alibase_20261101.vhd"
URL = "https://example.test/b.zip"


class Ecs:
    """Answers Cloud Assistant commands by what the script does."""

    def __init__(self, *, sid=SID, fail_on=None, boots=("b1", "b2"), session=1, inner="Drop"):
        self.receipt = {"passed": True, "identity": {"sid": sid}}
        self.fail_on, self.boots, self.session, self.inner = fail_on, list(boots), session, inner
        self.calls, self.scripts, self.state = [], [], None
        self.poll_failures = 0

    def __call__(self, action, **fields):
        self.calls.append(action)
        if action == "RunInstances":
            self.state = "Running"
            return {"InstanceIdSets": {"InstanceIdSet": [INSTANCE]}}
        if action == "StopInstance":
            self.state = "Stopped"
        if action == "DeleteInstance":
            self.state = None
        if action == "DescribeInstances":
            return {
                "Instances": {
                    "Instance": [{"InstanceId": INSTANCE, "Status": self.state}]
                    if self.state
                    else []
                }
            }
        if action == "DescribeSecurityGroupAttribute":
            return {"InnerAccessPolicy": self.inner, "Permissions": {"Permission": []}}
        if action == "DescribeCloudAssistantStatus":
            row = {"CloudAssistantStatus": "true"}
            return {"InstanceCloudAssistantStatusSet": {"InstanceCloudAssistantStatus": [row]}}
        if action == "RunCommand":
            self.scripts.append(base64.b64decode(fields["CommandContent"]).decode())
            return {"InvokeId": "t-1"}
        if action == "DescribeInvocationResults":
            if self.poll_failures:
                self.poll_failures -= 1
                raise RuntimeError("DescribeInvocationResults: CliError")
            return {"Invocation": {"InvocationResults": {"InvocationResult": [self._row()]}}}
        if action == "CreateImage":
            return {"ImageId": "m-1"}
        if action == "DescribeImages":
            return {"Images": {"Image": [{"Status": "Available"}]}}
        return {}

    def _row(self):
        script, ok = self.scripts[-1], True
        if self.fail_on and self.fail_on in script:
            text, ok = "boom", False
        elif "unattended-desktop.ps1" in script:
            text = json.dumps({"account": "po", "sid": SID}) + "\nb1"
        elif "desktop-preflight.ps1" in script:
            boot = self.boots.pop(0) if len(self.boots) > 1 else self.boots[0]
            preflight = json.dumps({"activeUserSessions": 1, "accountSession": self.session})
            text = json.dumps({"boot": boot, "preflight": preflight})
        elif "run-in-desktop.ps1" in script:
            text = json.dumps(
                {"finished": True, "output": "noise\nRECEIPT " + json.dumps(self.receipt) + "\n"}
            )
        else:
            text = "ok"
        output = base64.b64encode(text.encode()).decode()
        status = {"InvokeRecordStatus": "Finished", "ExitCode": 0}
        return {
            **(status if ok else {"InvokeRecordStatus": "Failed", "ExitCode": 1}),
            "Output": output,
        }


@pytest.fixture(autouse=True)
def network(monkeypatch):
    monkeypatch.setattr(settings, "CLOUD_AGENT_ALIYUN_ECS_VSWITCH", "vsw-1")
    monkeypatch.setattr(settings, "CLOUD_AGENT_ALIYUN_ECS_SECURITY_GROUP", "sg-1")


def run(ecs, bundle_url=lambda: URL, base=BASE):
    return bake.bake(ecs, base=base, bundle_url=bundle_url, bundle_sha256=SHA, sleep=lambda _: None)


def remote(ecs):
    return Remote(ecs, INSTANCE, lambda _: None)


def test_only_a_verified_desktop_becomes_an_image_and_the_instance_is_released():
    ecs = Ecs()
    assert run(ecs) == "m-1"
    order = ["RunInstances", "RebootInstance", "StopInstance", "CreateImage", "DeleteInstance"]
    assert [action for action in ecs.calls if action in order] == order
    assert not any("password" in script.lower() for script in ecs.scripts)


@pytest.mark.parametrize("broken", [{"fail_on": "bootstrap.ps1"}, {"sid": "S-1-5-21-9-9-9-500"}])
def test_a_failure_bakes_nothing_and_still_releases_the_instance(broken):
    ecs = Ecs(**broken)
    with pytest.raises(StageFailed):
        run(ecs)
    assert "CreateImage" not in ecs.calls and ecs.calls.count("DeleteInstance") == 1


@pytest.mark.parametrize("ecs, base", [(Ecs(inner="Accept"), BASE), (Ecs(), "m-custom")])
def test_nothing_is_bought_on_an_open_network_or_an_unknown_base(ecs, base):
    with pytest.raises(ValueError):
        run(ecs, base=base)
    assert "RunInstances" not in ecs.calls


def test_a_second_bake_is_refused():
    ecs = Ecs()
    ecs.state = "Running"
    with pytest.raises(RuntimeError, match="Another bake"):
        run(ecs)
    assert "RunInstances" not in ecs.calls


def test_a_release_that_never_works_is_reported_and_does_not_hide_the_failure(capsys):
    ecs = Ecs(fail_on="bootstrap.ps1")

    def stuck(action, **fields):
        if action == "DeleteInstance":
            raise RuntimeError("DeleteInstance: Throttling")
        return ecs(action, **fields)

    with pytest.raises(StageFailed):
        run(stuck)
    assert "not confirmed released" in capsys.readouterr().out


@pytest.mark.parametrize(
    "ecs, why",
    [(Ecs(boots=("b1",)), "boot_changed=False"), (Ecs(boots=("b2",), session=0), "session=0")],
)
def test_an_unfinished_reboot_or_a_missing_session_is_never_ready(ecs, why):
    with pytest.raises(StageFailed, match=why):
        bake.wait_for_desktop(remote(ecs), "b1", SID, attempts=2)


def test_every_install_attempt_asks_for_a_fresh_signed_url():
    ecs, seen = Ecs(fail_on="one.zip"), []

    def url():
        seen.append(f"https://example.test/{['one', 'two'][len(seen)]}.zip")
        return seen[-1]

    bake.install(remote(ecs), url, SHA)
    assert len(seen) == 2


def test_a_transient_poll_failure_never_resends_the_command():
    ecs = Ecs()
    ecs.poll_failures = 3
    assert remote(ecs).run("whoami") == "ok" and ecs.calls.count("RunCommand") == 1
    ecs.poll_failures = 99
    with pytest.raises(RuntimeError):
        remote(ecs).run("whoami")


@pytest.mark.parametrize("url", ["http://x/b.zip", "https://x/'b", "https://x/\nb", "file:///b"])
def test_what_reaches_a_script_is_validated(url):
    with pytest.raises(ValueError):
        bake.bootstrap_script(url, SHA)
    with pytest.raises(ValueError):
        bake.bootstrap_script(URL, "short")
    with pytest.raises(ValueError):
        bake.layers_script("not-a-sid")
    with pytest.raises(ValueError):
        Remote(Ecs(), "i-1; rm")


def test_a_new_instance_is_usable_only_after_the_cloud_assistant_reports_in():
    def offline(*_args, **_fields):
        return {"InstanceCloudAssistantStatusSet": {"InstanceCloudAssistantStatus": []}}

    wait_for_agent(Ecs(), INSTANCE, sleep=lambda _: None)
    with pytest.raises(StageFailed):
        wait_for_agent(offline, INSTANCE, sleep=lambda _: None, attempts=2)
