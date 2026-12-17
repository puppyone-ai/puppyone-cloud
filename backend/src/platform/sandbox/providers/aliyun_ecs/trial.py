"""Bounded, operator-only Windows trial. No automatic retries or credential handling."""

import argparse
import json
import subprocess
from datetime import UTC, datetime, timedelta
from uuid import UUID

PROFILE: str | None = None


def request(action, **fields):
    args = ["aliyun", "ecs", action, "--RegionId", "cn-hongkong"]
    if PROFILE:
        args.extend(["--profile", PROFILE])
    for key, value in fields.items():
        args.extend(["--" + key, str(value)])
    result = subprocess.run(args, text=True, capture_output=True, timeout=60, check=False)
    if result.returncode:
        try:
            code = json.loads(result.stderr or result.stdout)["error_code"]
        except (ValueError, KeyError, TypeError):
            code = "CliError"
        if (
            action == "RunInstances"
            and fields.get("DryRun") == "true"
            and code == "DryRunOperation"
        ):
            return {"validated": True}
        raise RuntimeError(f"{action}: {code}")
    return json.loads(result.stdout)


def provision(*, switch, group, image, operation: UUID, release: datetime, buy=False, call=request):
    if (
        not image.startswith(("win2022_", "win2025_"))
        or "_x64_" not in image
        or not image.endswith(".vhd")
    ):
        raise ValueError("Windows Server 2022 or 2025 desktop image required")
    remaining = release - datetime.now(UTC)
    if not timedelta(minutes=35) <= remaining <= timedelta(hours=2):
        raise ValueError("Expected a fixed release time within two hours")
    rules = call("DescribeSecurityGroupAttribute", SecurityGroupId=group)
    if any(rule.get("Direction") != "egress" for rule in rules["Permissions"]["Permission"]):
        raise ValueError("Trial requires no inbound rules")
    name = "win-eval-01"
    if call("DescribeInstances", InstanceName=name)["TotalCount"] != 0:
        raise RuntimeError("Trial already exists")
    args = {
        "InstanceType": "ecs.g7.xlarge",
        "ImageId": image,
        "Amount": 1,
        "InstanceChargeType": "PostPaid",
        "VSwitchId": switch,
        "SecurityGroupId": group,
        "SystemDisk.Category": "cloud_essd",
        "SystemDisk.Size": 100,
        "InternetChargeType": "PayByTraffic",
        "InternetMaxBandwidthOut": 5,
        "InstanceName": name,
        "ClientToken": str(operation),
        "AutoReleaseTime": release.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    if call("RunInstances", DryRun="true", **args) != {"validated": True}:
        raise RuntimeError("Unconfirmed dry run")
    if not buy:
        return "validated"
    ids = call("RunInstances", **args)["InstanceIdSets"]["InstanceIdSet"]
    if len(ids) != 1:
        raise RuntimeError("Check ECS inventory before retrying")
    return ids[0]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("switch", "group", "image"):
        parser.add_argument("--" + key, required=True)
    parser.add_argument("--operation", type=UUID, required=True)
    parser.add_argument("--release", type=datetime.fromisoformat, required=True)
    parser.add_argument("--buy", action="store_true")
    parser.add_argument("--profile")
    arguments = vars(parser.parse_args())
    PROFILE = arguments.pop("profile")
    print(provision(**arguments))
