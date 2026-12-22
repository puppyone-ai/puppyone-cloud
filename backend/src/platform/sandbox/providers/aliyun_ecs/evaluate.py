"""Operator-run, bounded acceptance of an unattended Windows desktop on one ECS instance.

No person signs in. Every step is a Cloud Assistant command; the bundle arrives through a
short-lived signed URL and is verified against a pinned SHA-256 before it runs. The instance
is always deleted at the end unless ``keep`` is set.
"""

import argparse
import base64
import json
import re
import signal
import sys
import time
import uuid
from collections.abc import Callable
from datetime import datetime
from uuid import UUID

from . import trial
from .client import EcsClient

DATA = r"C:\ProgramData\PuppyOne"
POLL_SECONDS = 3
MAX_POLL_FAILURES = 5
_SHA256 = re.compile(r"[0-9a-f]{64}")
_INSTANCE = re.compile(r"i-[a-z0-9]{8,40}")
_SID = re.compile(r"S-1-5-21-\d+-\d+-\d+-\d+")
_FINISHED = {"Finished", "Failed", "Stopped", "Timeout", "PartialFailed", "Invalid"}


class StageFailed(RuntimeError):
    pass


def bootstrap_script(url: str, sha256: str) -> str:
    if not url.startswith("https://") or any(ch in url for ch in "'`\"\r\n"):
        raise ValueError("Bundle URL must be a plain HTTPS URL")
    if not _SHA256.fullmatch(sha256):
        raise ValueError("A pinned SHA-256 is required")
    return f"""$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$stage='C:\\Windows\\Temp\\puppyone-stage'
if (Test-Path $stage) {{ Remove-Item $stage -Recurse -Force }}
New-Item -ItemType Directory $stage | Out-Null
Invoke-WebRequest -UseBasicParsing -Uri '{url}' -OutFile "$stage\\artifact.zip" -TimeoutSec 240
Expand-Archive "$stage\\artifact.zip" "$stage\\artifact"
$zip=(Get-ChildItem "$stage\\artifact" -Filter *.zip | Select-Object -First 1).FullName
$actual=(Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne '{sha256}') {{ throw 'bundle digest mismatch' }}
Expand-Archive $zip "$stage\\bundle"
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$stage\\bundle\\agent\\platform\\win32\\bootstrap.ps1" -Artifact 'sha256:{sha256}' -BundlePath $zip
if ($LASTEXITCODE -ne 0) {{ throw "bootstrap failed: $LASTEXITCODE" }}
Remove-Item $stage -Recurse -Force
"""


def prepare_desktop_script() -> str:
    return f"""$ErrorActionPreference='Stop'
& '{DATA}\\agent\\platform\\win32\\unattended-desktop.ps1'
(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString('o')
"""


def layers_script(sid: str) -> str:
    if not _SID.fullmatch(sid):
        raise ValueError("A local account SID is required")
    return f"""$ErrorActionPreference='Stop'
$env:PUPPYONE_HOST_USER_SID='{sid}'
$node='{DATA}\\tools\\node\\node.exe'; $run='{DATA}\\agent\\layers\\run.mjs'
$layers=@('windows-system-base','windows-computer-use','windows-desktop','windows-host')
$entries=@{{}}; foreach ($id in $layers) {{ $entries[$id]=@{{version=1;allowed=$true;reason=$null}} }}
$plan=@{{written_at=(Get-Date).ToUniversalTime().ToString('o');layers=$entries}} | ConvertTo-Json -Depth 5 -Compress
$plan | & $node $run plan --write | Out-Null
& $node $run ensure --respect-plan windows-desktop windows-host | Out-String
if ($LASTEXITCODE -ne 0) {{ throw "layers failed: $LASTEXITCODE" }}
"""


def state_script(sid: str) -> str:
    if not _SID.fullmatch(sid):
        raise ValueError("A local account SID is required")
    return f"""$ErrorActionPreference='Stop'
@{{boot=(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString('o');
  preflight=(& powershell.exe -NoProfile -ExecutionPolicy Bypass -File '{DATA}\\agent\\platform\\win32\\desktop-preflight.ps1' -AccountSid '{sid}' | Out-String).Trim()}} | ConvertTo-Json -Compress
"""


def acceptance_script(sid: str) -> str:
    if not _SID.fullmatch(sid):
        raise ValueError("A local account SID is required")
    return (
        f"& '{DATA}\\agent\\platform\\win32\\run-in-desktop.ps1' "
        f"-ScriptPath '{DATA}\\agent\\tests\\windows-unattended.acceptance.ps1' "
        f"-AccountSid '{sid}' -TimeoutSec 240"
    )


class Remote:
    def __init__(self, call: Callable[..., dict], instance: str, sleep=time.sleep) -> None:
        if not _INSTANCE.fullmatch(instance):
            raise ValueError("Invalid ECS instance id")
        self.call, self.instance, self.sleep = call, instance, sleep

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


def wait_for_desktop(remote: Remote, boot_before: str, sid: str, *, attempts: int = 120) -> dict:
    """The machine rebooted and Windows signed the desktop account in without a person."""
    last = "not reachable"
    for _ in range(attempts):
        try:
            state = json.loads(remote.run(state_script(sid), timeout=60).strip())
            preflight = json.loads(state["preflight"])
            if state["boot"] != boot_before and preflight.get("accountSession", 0) >= 1:
                return {"boot": state["boot"], **preflight}
            last = f"boot_changed={state['boot'] != boot_before} account_session={preflight.get('accountSession')}"
        except (StageFailed, RuntimeError, KeyError, ValueError) as exc:
            last = type(exc).__name__
        remote.sleep(10)
    raise StageFailed(f"Desktop did not appear after reboot ({last})")


def parse_receipt(output: str) -> dict:
    wrapper = json.loads(output[output.index("{") :])
    marker = wrapper["output"].rfind("RECEIPT ")
    if not wrapper.get("finished") or marker < 0:
        raise StageFailed("Acceptance did not finish with a receipt")
    return json.loads(wrapper["output"][marker + len("RECEIPT ") :].splitlines()[0])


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


def github_artifact_url(repository: str, artifact_id: int) -> str:
    """A one-minute signed download URL. The GitHub token never leaves this machine."""
    import subprocess
    import urllib.error
    import urllib.request

    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repository):
        raise ValueError("Invalid repository")
    token = subprocess.run(
        ["gh", "auth", "token"], capture_output=True, text=True, timeout=20, check=True
    ).stdout.strip()

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    request = urllib.request.Request(
        f"https://api.github.com/repos/{repository}/actions/artifacts/{int(artifact_id)}/zip",
        headers={"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"},
    )
    for attempt in range(3):
        try:
            urllib.request.build_opener(NoRedirect).open(request, timeout=30)
        except urllib.error.HTTPError as redirect:
            location = redirect.headers.get("Location") if redirect.code == 302 else None
            if location:
                return location
            break
        except (urllib.error.URLError, TimeoutError):
            # A read-only request: a dropped TLS connection is safe to repeat.
            time.sleep(2 * (attempt + 1))
    raise StageFailed("GitHub did not return a signed artifact URL")


def marker_script(token: str | None = None) -> str:
    """Write (token given) or read the marker that proves the disk survived a stop and start."""
    path = f"{DATA}\\run\\resume-marker.txt"
    if token is None:
        return f"[IO.File]::ReadAllText('{path}')"
    if not re.fullmatch(r"[0-9a-f]{32}", token):
        raise ValueError("Invalid marker")
    return f"[IO.File]::WriteAllText('{path}', '{token}')"


def wait_for_state(
    client: EcsClient, instance: str, wanted: str, *, sleep=time.sleep, attempts: int = 60
) -> None:
    for _ in range(attempts):
        row = client.get(instance)
        if row and row["state"] == wanted:
            return
        sleep(10)
    raise StageFailed(f"Instance did not reach {wanted}")


def resume_check(
    call: Callable[..., dict], remote: Remote, instance: str, sid: str, *, sleep=time.sleep
) -> dict:
    """Stop compute billing, start again: files persist and the desktop returns by itself."""
    token = uuid.uuid4().hex
    remote.run(marker_script(token), timeout=60)
    boot = json.loads(remote.run(state_script(sid), timeout=60).strip())["boot"]
    client = EcsClient(call)
    try:
        client.stop(instance)
    except RuntimeError:
        # Some instance types cannot stop billing; the state check is what matters here.
        client.stop(instance, keep_billing=True)
    wait_for_state(client, instance, "Stopped", sleep=sleep)
    client.start(instance)
    wait_for_state(client, instance, "Running", sleep=sleep)
    wait_for_agent(call, instance, sleep=sleep)
    desktop = wait_for_desktop(remote, boot, sid)
    survived = remote.run(marker_script(), timeout=60).strip() == token
    receipt = parse_receipt(remote.run(acceptance_script(sid), timeout=420))
    return {
        "desktop": desktop,
        "marker_survived": survived,
        "passed": survived and bool(receipt.get("passed")) and receipt["identity"]["sid"] == sid,
    }


def bootstrap(
    remote: Remote, bundle_url: str | Callable[[], str], sha256: str, *, attempts: int = 2
) -> None:
    """The signed URL lives one minute, so every attempt asks for a fresh one."""
    for attempt in range(attempts):
        try:
            url = bundle_url() if callable(bundle_url) else bundle_url
            remote.run(bootstrap_script(url, sha256), timeout=900)
            return
        except StageFailed:
            if attempt + 1 == attempts:
                raise
            remote.sleep(5)


def release(
    call: Callable[..., dict], instance: str, *, sleep=time.sleep, attempts: int = 4
) -> str | None:
    """Delete the instance and confirm it is gone. Returns an error text, never raises."""
    client = EcsClient(call)
    error = "not confirmed"
    for attempt in range(attempts):
        try:
            client.delete(instance)
            for _ in range(6):
                if client.get(instance) is None:
                    return None
                sleep(5)
        except (RuntimeError, KeyError, ValueError) as exc:
            error = type(exc).__name__
        sleep(2 * (attempt + 1))
    return error


def evaluate(
    *,
    call: Callable[..., dict],
    instance: str,
    bundle_url: str | Callable[[], str],
    bundle_sha256: str,
    keep: bool = False,
    keep_on_success: bool = False,
    resume: bool = False,
    sleep=time.sleep,
) -> dict:
    remote = Remote(call, instance, sleep)
    report: dict = {"instance": instance, "stages": []}
    retained = keep
    try:
        bootstrap(remote, bundle_url, bundle_sha256)
        report["stages"].append("bootstrap")
        prepared = remote.run(prepare_desktop_script(), timeout=300)
        account = json.loads(prepared[prepared.index("{") : prepared.index("}") + 1])
        sid = account["sid"]
        boot_before = prepared.strip().splitlines()[-1]
        report["stages"].append("desktop_account")
        remote.run(layers_script(sid), timeout=900)
        report["stages"].append("layers")
        call("RebootInstance", InstanceId=instance)
        report["desktop"] = wait_for_desktop(remote, boot_before, sid)
        report["stages"].append("unattended_session")
        receipt = parse_receipt(remote.run(acceptance_script(sid), timeout=420))
        report["receipt"] = receipt
        report["passed"] = bool(receipt.get("passed")) and receipt["identity"]["sid"] == sid
        if resume and report["passed"]:
            report["resume"] = resume_check(call, remote, instance, sid, sleep=sleep)
            report["passed"] = report["resume"]["passed"]
        retained = keep or (keep_on_success and report["passed"] is True)
        return report
    finally:
        if not retained:
            failure = release(call, instance, sleep=sleep)
            report["released"] = failure is None
            if failure:
                # Never hide the real error; the instance's own auto-release time is the backstop.
                report["release_error"] = failure
                print(
                    f"WARNING: {instance} was not confirmed released ({failure})", file=sys.stderr
                )


def _stop(*_: object) -> None:
    raise KeyboardInterrupt


def main() -> int:
    # A terminated run must still release the instance it bought.
    signal.signal(signal.SIGTERM, _stop)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--instance", help="Existing instance; otherwise one is bought")
    parser.add_argument("--switch")
    parser.add_argument("--group")
    parser.add_argument("--image")
    parser.add_argument("--operation", type=UUID)
    parser.add_argument("--release", type=datetime.fromisoformat)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--bundle-url")
    source.add_argument("--github-artifact", help="owner/repo:artifact-id")
    parser.add_argument("--bundle-sha256", required=True)
    parser.add_argument("--profile")
    parser.add_argument(
        "--keep",
        action="store_true",
        help="retain a new instance only on success; always retain an existing instance",
    )
    parser.add_argument("--resume", action="store_true", help="also stop, start and re-verify")
    args = parser.parse_args()
    trial.PROFILE = args.profile
    instance = args.instance
    if not instance:
        wanted = (args.switch, args.group, args.image, args.operation, args.release)
        if not all(wanted):
            parser.error("--switch --group --image --operation --release are required to buy")
        instance = trial.provision(
            switch=args.switch,
            group=args.group,
            image=args.image,
            operation=args.operation,
            release=args.release,
            buy=True,
            call=trial.request,
        )
        try:
            wait_for_agent(trial.request, instance)
        except BaseException:
            release(trial.request, instance)
            raise
    bundle_url = args.bundle_url
    if args.github_artifact:
        repository, _, artifact = args.github_artifact.partition(":")

        def bundle_url() -> str:
            return github_artifact_url(repository, int(artifact))

    report = evaluate(
        call=trial.request,
        instance=instance,
        bundle_url=bundle_url,
        bundle_sha256=args.bundle_sha256,
        keep=args.keep and bool(args.instance),
        keep_on_success=args.keep and not args.instance,
        resume=args.resume,
    )
    report["receipt"] = {
        key: value for key, value in report.get("receipt", {}).items() if key != "report"
    }
    print(json.dumps(report, ensure_ascii=False))
    return 0 if report.get("passed") and not report.get("release_error") else 1


if __name__ == "__main__":
    raise SystemExit(main())
