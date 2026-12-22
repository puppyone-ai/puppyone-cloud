"""Bake the Windows machine image that every new ECS computer starts from.

Runs the full unattended acceptance on a bought instance first, so an image can only come
from a machine whose desktop was seen working, then removes what belongs to that machine.
"""

import argparse
import json
import signal
import time
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from . import evaluate as ev
from . import trial
from .client import EcsClient

# Runs last: nothing of the acceptance, and no machine identity, goes into the image.
CLEAN = f"""$ErrorActionPreference='Stop'
& '{ev.DATA}\\agent\\platform\\win32\\machine.ps1' -Install
foreach ($path in 'run\\machine','run\\desktop-jobs','run\\tunnel','host-enrollment') {{
  $full=Join-Path '{ev.DATA}' $path; if (Test-Path $full) {{ Remove-Item $full -Recurse -Force }}
}}
# Alibaba renames a new instance; the automatic sign-in must not name the old one.
Set-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon' DefaultDomainName '.'
Get-LocalUser | Where-Object {{ $_.Name -like 'po_t_*' }} | Remove-LocalUser
if (-not (Get-ScheduledTask -TaskName PuppyOneMachine)) {{ throw 'boot task missing' }}
'clean'
"""


def bake(call, instance: str, name: str, *, sleep=time.sleep) -> str:
    client = EcsClient(call)
    ev.Remote(call, instance, sleep).run(CLEAN, timeout=120)
    client.stop(instance, keep_billing=True)
    ev.wait_for_state(client, instance, "Stopped", sleep=sleep)
    image = call("CreateImage", InstanceId=instance, ImageName=name)["ImageId"]
    for _ in range(120):
        rows = call("DescribeImages", ImageId=image, Status="Creating,Available,CreateFailed")
        rows = rows["Images"]["Image"]
        status = rows[0]["Status"] if rows else "Creating"
        if status == "Available":
            return image
        if status == "CreateFailed":
            break
        sleep(10)
    raise ev.StageFailed("The image was not created")


def main() -> int:
    signal.signal(signal.SIGTERM, ev._stop)
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("switch", "group", "image", "github-artifact", "bundle-sha256"):
        parser.add_argument("--" + key, required=True)
    parser.add_argument("--profile")
    args = parser.parse_args()
    trial.PROFILE = args.profile
    call = trial.request
    instance = trial.provision(
        switch=args.switch,
        group=args.group,
        image=args.image,
        operation=uuid4(),
        release=datetime.now(UTC) + timedelta(minutes=110),
        buy=True,
    )
    try:
        ev.wait_for_agent(call, instance)
        repository, _, artifact = args.github_artifact.partition(":")
        report = ev.evaluate(
            call=call,
            instance=instance,
            bundle_url=lambda: ev.github_artifact_url(repository, int(artifact)),
            bundle_sha256=args.bundle_sha256,
            keep=True,
        )
        if not report["passed"]:
            raise ev.StageFailed("The desktop acceptance did not pass")
        name = f"puppyone-windows-{args.bundle_sha256[:12]}-{datetime.now(UTC):%Y%m%d%H%M}"
        print(json.dumps({"image": bake(call, instance, name), "name": name}))
        return 0
    finally:
        if failure := ev.release(call, instance):
            print(f"WARNING: {instance} was not confirmed released ({failure})", flush=True)


if __name__ == "__main__":
    raise SystemExit(main())
