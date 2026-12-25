"""Bake the Windows machine image that every new ECS computer starts from.

Operator-run. Buys one instance, installs a pinned bundle through Cloud Assistant, reboots it
and operates its desktop with no person signing in; only a machine that passed becomes an
image. The instance is always deleted at the end, and releases itself if this process dies.

    python -m src.platform.sandbox.providers.aliyun_ecs.bake \\
        --base win2022_... --github-artifact owner/repo:id --bundle-sha256 ...

Region, network, instance type and credentials are the deployment's CLOUD_AGENT_ALIYUN_ECS_*.
"""

import argparse
import json
import re
import signal
import subprocess
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from datetime import UTC, datetime, timedelta

from src.config import settings

from .api import ecs_call
from .client import (
    DATA,
    EcsClient,
    Remote,
    StageFailed,
    require_isolated_group,
    wait_for_agent,
    wait_for_state,
)

NAME = "puppyone-image-bake"
_SHA256 = re.compile(r"[0-9a-f]{64}")
_SID = re.compile(r"S-1-5-21-\d+-\d+-\d+-\d+")

# Runs last: nothing of the acceptance, and no machine identity, goes into the image.
CLEAN = f"""$ErrorActionPreference='Stop'
& '{DATA}\\agent\\platform\\win32\\machine.ps1' -Install
foreach ($path in 'run\\machine','run\\desktop-jobs','run\\tunnel','host-enrollment') {{
  $full=Join-Path '{DATA}' $path; if (Test-Path $full) {{ Remove-Item $full -Recurse -Force }}
}}
# Alibaba renames a new instance; the automatic sign-in must not name the old one.
Set-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon' DefaultDomainName '.'
Get-LocalUser | Where-Object {{ $_.Name -like 'po_t_*' }} | Remove-LocalUser
if (-not (Get-ScheduledTask -TaskName PuppyOneMachine)) {{ throw 'boot task missing' }}
'clean'
"""


def buy(call: Callable[..., dict], base: str) -> str:
    if not re.fullmatch(r"win20(22|25)_[\w.]*_x64_[\w.-]+\.vhd", base):
        raise ValueError("Windows Server 2022 or 2025 desktop image required")
    group = settings.CLOUD_AGENT_ALIYUN_ECS_SECURITY_GROUP
    require_isolated_group(call("DescribeSecurityGroupAttribute", SecurityGroupId=group))
    if EcsClient(call).find(NAME):
        raise RuntimeError("Another bake is running")
    release = datetime.now(UTC) + timedelta(minutes=110)
    bought = call(
        "RunInstances",
        **{
            "InstanceType": settings.CLOUD_AGENT_ALIYUN_ECS_INSTANCE_TYPE,
            "ImageId": base,
            "Amount": 1,
            "InstanceChargeType": "PostPaid",
            "VSwitchId": settings.CLOUD_AGENT_ALIYUN_ECS_VSWITCH,
            "SecurityGroupId": group,
            "SystemDisk.Category": "cloud_essd",
            "SystemDisk.Size": 100,
            "InternetChargeType": "PayByTraffic",
            "InternetMaxBandwidthOut": 5,
            "InstanceName": NAME,
            "AutoReleaseTime": release.strftime("%Y-%m-%dT%H:%M:00Z"),
        },
    )
    [instance] = bought["InstanceIdSets"]["InstanceIdSet"]
    return instance


def github_artifact_url(repository: str, artifact_id: int) -> str:
    """A one-minute signed download URL. The GitHub token never leaves this machine."""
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


def layers_script(sid: str) -> str:
    if not _SID.fullmatch(sid):
        raise ValueError("A local account SID is required")
    return f"""$ErrorActionPreference='Stop'
$env:PUPPYONE_HOST_USER_SID='{sid}'
$node='{DATA}\\tools\\node\\node.exe'; $run='{DATA}\\agent\\layers\\run.mjs'
$layers=@('windows-system-base','windows-computer-use','windows-desktop','windows-host')
$entries=@{{}}; foreach ($id in $layers) {{
  $version=(Get-Content "{DATA}\\agent\\layers\\$id\\layer.json" -Raw | ConvertFrom-Json).version
  $entries[$id]=@{{version=$version;allowed=$true;reason=$null}}
}}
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
                if client.state(instance) is None:
                    return None
                sleep(5)
        except (RuntimeError, KeyError, ValueError) as exc:
            error = type(exc).__name__
        sleep(2 * (attempt + 1))
    return error


def install(remote: Remote, bundle_url: Callable[[], str], sha256: str, *, attempts=2) -> None:
    """The signed URL lives one minute, so every attempt asks for a fresh one."""
    for attempt in range(attempts):
        try:
            remote.run(bootstrap_script(bundle_url(), sha256), timeout=900)
            return
        except StageFailed:
            if attempt + 1 == attempts:
                raise
            remote.sleep(5)


def verify(remote: Remote) -> None:
    """Set up the desktop account, reboot, and operate the desktop Windows signs in to."""
    prepared = remote.run(
        f"$ErrorActionPreference='Stop'\n& '{DATA}\\agent\\platform\\win32\\unattended-desktop.ps1'\n"
        "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString('o')\n",
        timeout=300,
    )
    sid = json.loads(prepared[prepared.index("{") : prepared.index("}") + 1])["sid"]
    remote.run(layers_script(sid), timeout=900)
    remote.call("RebootInstance", InstanceId=remote.instance)
    wait_for_desktop(remote, prepared.strip().splitlines()[-1], sid)
    receipt = parse_receipt(remote.run(acceptance_script(sid), timeout=420))
    if receipt.get("passed") is not True or receipt["identity"]["sid"] != sid:
        raise StageFailed("The desktop acceptance did not pass")


def capture(remote: Remote, name: str) -> str:
    client = EcsClient(remote.call)
    remote.run(CLEAN, timeout=120)
    client.stop(remote.instance, keep_billing=True)
    wait_for_state(client, remote.instance, "Stopped", sleep=remote.sleep)
    image = remote.call("CreateImage", InstanceId=remote.instance, ImageName=name)["ImageId"]
    for _ in range(120):
        rows = remote.call(
            "DescribeImages", ImageId=image, Status="Creating,Available,CreateFailed"
        )
        rows = rows["Images"]["Image"]
        status = rows[0]["Status"] if rows else "Creating"
        if status == "Available":
            return image
        if status == "CreateFailed":
            break
        remote.sleep(10)
    raise StageFailed("The image was not created")


def bake(call, *, base: str, bundle_url, bundle_sha256: str, sleep=time.sleep) -> str:
    instance = buy(call, base)
    try:
        wait_for_agent(call, instance, sleep=sleep)
        remote = Remote(call, instance, sleep)
        install(remote, bundle_url, bundle_sha256)
        verify(remote)
        return capture(
            remote, f"puppyone-windows-{bundle_sha256[:12]}-{datetime.now(UTC):%Y%m%d%H%M}"
        )
    finally:
        if failure := release(call, instance, sleep=sleep):
            # Never hide the real error; the automatic release time is the backstop.
            print(f"WARNING: {instance} was not confirmed released ({failure})", flush=True)


def _stop(*_: object) -> None:
    raise KeyboardInterrupt


def main() -> None:
    signal.signal(signal.SIGTERM, _stop)  # A terminated run must still release its instance.
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True, help="Alibaba's public Windows Server image id")
    parser.add_argument("--github-artifact", required=True, help="owner/repo:artifact-id")
    parser.add_argument("--bundle-sha256", required=True)
    args = parser.parse_args()
    repository, _, artifact = args.github_artifact.partition(":")
    image = bake(
        ecs_call(),
        base=args.base,
        bundle_url=lambda: github_artifact_url(repository, int(artifact)),
        bundle_sha256=args.bundle_sha256,
    )
    print(json.dumps({"image": image}))


if __name__ == "__main__":
    main()
