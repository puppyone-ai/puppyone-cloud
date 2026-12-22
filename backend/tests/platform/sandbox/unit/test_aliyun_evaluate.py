import base64
import json
from unittest.mock import Mock

import pytest

from src.platform.sandbox.providers.aliyun_ecs import evaluate as ev

SID = "S-1-5-21-1-2-3-1001"
SHA = "a" * 64
INSTANCE = "i-abcdefgh12345678"


def _output(text: str) -> str:
    return base64.b64encode(text.encode()).decode()


def _wrapper(receipt: dict) -> str:
    return json.dumps(
        {"finished": True, "exit_code": 0, "output": "noise\nRECEIPT " + json.dumps(receipt) + "\n"}
    )


class FakeEcs:
    """Answers Cloud Assistant commands by what the script does."""

    def __init__(self, *, receipt=None, fail_on=None, boots=("b1", "b1", "b2"), sessions=(0, 1)):
        self.receipt = (
            receipt if receipt is not None else {"passed": True, "identity": {"sid": SID}}
        )
        self.fail_on, self.scripts, self.calls = fail_on, [], []
        self.boots, self.sessions = list(boots), list(sessions)
        self.last = ""
        self.states, self.marker, self.keep_marker = ["Running"], None, True

    def __call__(self, action, **fields):
        self.calls.append(action)
        if action == "RunCommand":
            self.last = base64.b64decode(fields["CommandContent"]).decode()
            self.scripts.append(self.last)
            return {"InvokeId": "t-1"}
        if action == "StopInstance":
            self.stop_fields = fields
            self.states = ["Stopping", "Stopped"]
            return {}
        if action == "StartInstance":
            self.states = ["Starting", "Running"]
            return {}
        if action == "DeleteInstance":
            self.deleted = True
            return {}
        if action == "DescribeInstances":
            if getattr(self, "deleted", False):
                return {"Instances": {"Instance": []}}
            state = self.states.pop(0) if len(self.states) > 1 else self.states[0]
            return {"Instances": {"Instance": [{"Status": state}]}}
        if action == "DescribeCloudAssistantStatus":
            row = {"CloudAssistantStatus": "true"}
            return {"InstanceCloudAssistantStatusSet": {"InstanceCloudAssistantStatus": [row]}}
        if action == "DescribeInvocationResults":
            return {"Invocation": {"InvocationResults": {"InvocationResult": [self._row()]}}}
        return {}

    def _row(self):
        script = self.last
        if self.fail_on and self.fail_on in script:
            return {"InvokeRecordStatus": "Failed", "ExitCode": 1, "Output": _output("boom")}
        if "resume-marker.txt" in script:
            if "WriteAllText" in script:
                self.marker = script.split("'")[-2]
                text = ""
            else:
                text = self.marker if self.keep_marker else "gone"
        elif "unattended-desktop.ps1" in script:
            text = json.dumps({"account": "po", "sid": SID}) + "\n2026-01-01T00:00:00"
        elif "desktop-preflight.ps1" in script:
            boot = self.boots.pop(0) if len(self.boots) > 1 else self.boots[0]
            sessions = self.sessions.pop(0) if len(self.sessions) > 1 else self.sessions[0]
            text = json.dumps(
                {
                    "boot": boot,
                    "preflight": json.dumps(
                        {"activeUserSessions": sessions, "accountSession": sessions, "missing": []}
                    ),
                }
            )
        elif "run-in-desktop.ps1" in script:
            text = _wrapper(self.receipt)
        else:
            text = "ok"
        return {"InvokeRecordStatus": "Finished", "ExitCode": 0, "Output": _output(text)}


def _run(ecs, **kwargs):
    return ev.evaluate(
        call=ecs,
        instance=INSTANCE,
        bundle_url="https://example.test/b.zip",
        bundle_sha256=SHA,
        sleep=lambda _: None,
        **kwargs,
    )


def test_the_whole_flow_needs_no_person_and_releases_the_instance():
    ecs = FakeEcs(boots=("2026-01-01T00:00:00", "2026-01-01T00:00:00", "later"), sessions=(0, 1))
    report = _run(ecs)
    assert report["passed"] and report["released"]
    assert report["stages"] == ["bootstrap", "desktop_account", "layers", "unattended_session"]
    assert ecs.calls.index("RebootInstance") < ecs.calls.index("DeleteInstance")
    assert "ConnectInstance" not in ecs.calls
    assert not any("password" in script.lower() for script in ecs.scripts)


def test_an_unfinished_reboot_or_a_missing_session_is_never_ready():
    ecs = FakeEcs(boots=("same",), sessions=(1,))
    remote = ev.Remote(ecs, INSTANCE, lambda _: None)
    with pytest.raises(ev.StageFailed, match="boot_changed=False"):
        ev.wait_for_desktop(remote, "same", SID, attempts=3)
    ecs = FakeEcs(boots=("new",), sessions=(0,))
    with pytest.raises(ev.StageFailed, match="account_session=0"):
        ev.wait_for_desktop(ev.Remote(ecs, INSTANCE, lambda _: None), "old", SID, attempts=3)


def test_a_failed_stage_still_deletes_the_instance():
    ecs = FakeEcs(fail_on="bootstrap.ps1")
    with pytest.raises(ev.StageFailed):
        _run(ecs)
    assert "DeleteInstance" in ecs.calls and "RebootInstance" not in ecs.calls


def test_a_receipt_from_another_account_does_not_pass():
    ecs = FakeEcs(
        receipt={"passed": True, "identity": {"sid": "S-1-5-21-9-9-9-500"}},
        boots=("a", "a", "b"),
    )
    assert _run(ecs)["passed"] is False


def test_keep_leaves_the_instance_for_inspection():
    ecs = FakeEcs(boots=("a", "a", "b"))
    assert "released" not in _run(ecs, keep=True)
    assert "DeleteInstance" not in ecs.calls


@pytest.mark.parametrize("url", ["http://x/b.zip", "https://x/'b", "https://x/\nb", "file:///b"])
def test_bundle_url_must_be_plain_https(url):
    with pytest.raises(ValueError):
        ev.bootstrap_script(url, SHA)


def test_inputs_are_pinned_and_validated():
    with pytest.raises(ValueError):
        ev.bootstrap_script("https://x/b.zip", "short")
    with pytest.raises(ValueError):
        ev.layers_script("not-a-sid")
    with pytest.raises(ValueError):
        ev.Remote(Mock(), "i-1; rm")


def test_a_new_instance_is_usable_only_after_the_cloud_assistant_reports_in():
    answers = iter([False, False, True])

    def call(action, **fields):
        assert action == "DescribeCloudAssistantStatus"
        status = "true" if next(answers) else "false"
        return {
            "InstanceCloudAssistantStatusSet": {
                "InstanceCloudAssistantStatus": [{"CloudAssistantStatus": status}]
            }
        }

    ev.wait_for_agent(call, INSTANCE, sleep=lambda _: None)
    with pytest.raises(ev.StageFailed):
        ev.wait_for_agent(
            lambda *_a, **_k: {
                "InstanceCloudAssistantStatusSet": {"InstanceCloudAssistantStatus": []}
            },
            INSTANCE,
            sleep=lambda _: None,
            attempts=2,
        )


def test_the_signed_url_is_resolved_at_bootstrap_not_at_start():
    ecs = FakeEcs(boots=("a", "a", "b"))
    calls = []

    def provider():
        calls.append(len(ecs.calls))
        return "https://example.test/signed.zip"

    ev.evaluate(
        call=ecs, instance=INSTANCE, bundle_url=provider, bundle_sha256=SHA, sleep=lambda _: None
    )
    assert calls == [0]
    assert "https://example.test/signed.zip" in ecs.scripts[0]
    assert "signed.zip" not in "".join(ecs.scripts[1:])


def _resumable(**kwargs):
    ecs = FakeEcs(boots=("a", "a", "b", "b", "c"), sessions=(0, 1), **kwargs)
    return ecs, _run(ecs, resume=True)


def test_resume_proves_the_disk_and_the_desktop_survive_a_stop_and_start():
    ecs, report = _resumable()
    assert report["passed"] and report["resume"]["marker_survived"]
    assert ecs.stop_fields["StoppedMode"] == "StopCharging"
    order = [
        call for call in ecs.calls if call in ("StopInstance", "StartInstance", "DeleteInstance")
    ]
    assert order == ["StopInstance", "StartInstance", "DeleteInstance"]


def test_resume_fails_when_the_marker_is_lost_but_still_releases():
    ecs = FakeEcs(boots=("a", "a", "b", "b", "c"), sessions=(0, 1))
    ecs.keep_marker = False
    report = _run(ecs, resume=True)
    assert report["passed"] is False and report["resume"]["marker_survived"] is False
    assert report["released"]


def test_a_transient_poll_failure_does_not_resend_the_command_or_abort_the_run():
    baseline = FakeEcs(boots=("a", "a", "b"))
    _run(baseline)
    ecs = FakeEcs(boots=("a", "a", "b"))
    state = {"failures": 3}

    def flaky(action, **fields):
        if action == "DescribeInvocationResults" and state["failures"]:
            state["failures"] -= 1
            raise RuntimeError("DescribeInvocationResults: CliError")
        return ecs(action, **fields)

    report = ev.evaluate(
        call=flaky,
        instance=INSTANCE,
        bundle_url="https://example.test/b.zip",
        bundle_sha256=SHA,
        sleep=lambda _: None,
    )
    assert report["passed"] and state["failures"] == 0
    assert ecs.calls.count("RunCommand") == baseline.calls.count("RunCommand")


def test_persistent_poll_failures_still_fail_and_release():
    ecs = FakeEcs()

    def broken(action, **fields):
        if action == "DescribeInvocationResults":
            raise RuntimeError("DescribeInvocationResults: CliError")
        return ecs(action, **fields)

    with pytest.raises(RuntimeError):
        ev.evaluate(
            call=broken,
            instance=INSTANCE,
            bundle_url="https://example.test/b.zip",
            bundle_sha256=SHA,
            sleep=lambda _: None,
        )
    assert "DeleteInstance" in ecs.calls


def test_readiness_follows_the_expected_account_not_any_signed_in_user():
    ecs = FakeEcs(boots=("new",), sessions=(1,))
    original = ecs._row

    def another_user_only():
        row = original()
        text = base64.b64decode(row["Output"]).decode()
        if "preflight" in text:
            state = json.loads(text)
            inner = json.loads(state["preflight"])
            inner["accountSession"] = 0
            state["preflight"] = json.dumps(inner)
            row["Output"] = _output(json.dumps(state))
        return row

    ecs._row = another_user_only
    with pytest.raises(ev.StageFailed, match="account_session=0"):
        ev.wait_for_desktop(ev.Remote(ecs, INSTANCE, lambda _: None), "old", SID, attempts=2)


def test_release_retries_and_confirms_absence():
    calls = {"delete": 0}
    gone = {"value": False}

    def call(action, **fields):
        if action == "DeleteInstance":
            calls["delete"] += 1
            if calls["delete"] < 3:
                raise RuntimeError("DeleteInstance: Throttling")
            gone["value"] = True
            return {}
        return {"Instances": {"Instance": [] if gone["value"] else [{"Status": "Running"}]}}

    assert ev.release(call, INSTANCE, sleep=lambda _: None) is None
    assert calls["delete"] == 3


def test_a_release_that_never_works_is_reported_and_does_not_hide_the_real_failure(capsys):
    ecs = FakeEcs(fail_on="bootstrap.ps1")
    real = ecs.__call__

    def stuck(action, **fields):
        if action == "DeleteInstance":
            raise RuntimeError("DeleteInstance: Throttling")
        return real(action, **fields)

    with pytest.raises(ev.StageFailed):
        ev.evaluate(
            call=stuck,
            instance=INSTANCE,
            bundle_url="https://example.test/b.zip",
            bundle_sha256=SHA,
            sleep=lambda _: None,
        )
    assert "not confirmed released" in capsys.readouterr().err


def test_bootstrap_asks_for_a_fresh_signed_url_on_every_attempt():
    ecs = FakeEcs(boots=("a", "a", "b"))
    ecs.fail_on = "bootstrap.ps1"
    urls = iter(["https://example.test/one.zip", "https://example.test/two.zip"])
    seen = []

    def provider():
        seen.append(next(urls))
        if len(seen) == 2:
            ecs.fail_on = None
        return seen[-1]

    remote = ev.Remote(ecs, INSTANCE, lambda _: None)
    ev.bootstrap(remote, provider, SHA)
    assert seen == ["https://example.test/one.zip", "https://example.test/two.zip"]
    with pytest.raises(ev.StageFailed):
        ecs.fail_on = "bootstrap.ps1"
        ev.bootstrap(remote, "https://example.test/x.zip", SHA, attempts=2)


def test_new_instance_handoff_requires_a_verified_desktop():
    ready = FakeEcs(boots=("a", "a", "b"))
    assert _run(ready, keep_on_success=True)["passed"]
    assert "DeleteInstance" not in ready.calls
    failed = FakeEcs(fail_on="bootstrap.ps1")
    with pytest.raises(ev.StageFailed):
        _run(failed, keep_on_success=True)
    assert "DeleteInstance" in failed.calls
    retained = FakeEcs(fail_on="bootstrap.ps1")
    with pytest.raises(ev.StageFailed):
        _run(retained, keep=True)
    assert "DeleteInstance" not in retained.calls
