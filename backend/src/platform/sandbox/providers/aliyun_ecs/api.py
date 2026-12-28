"""One ECS call, ``call(action, **fields)``: signed over HTTPS, or the CLI in development."""

import base64
import hashlib
import hmac
import json
import subprocess
import time
import uuid
from collections.abc import Callable
from datetime import UTC, datetime
from functools import partial
from urllib.parse import quote

import httpx

from src.config import settings


def _quote(value: object) -> str:
    return quote(str(value), safe="~")


def signed_params(action: str, fields: dict, *, key_id: str, secret: str, region: str) -> dict:
    """Alibaba RPC signature 1.0 for a POST."""
    params = {
        "Action": action,
        "RegionId": region,
        "Format": "JSON",
        "Version": "2014-05-26",
        "AccessKeyId": key_id,
        "SignatureMethod": "HMAC-SHA1",
        "SignatureVersion": "1.0",
        "SignatureNonce": uuid.uuid4().hex,
        "Timestamp": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        **{key: str(value) for key, value in fields.items()},
    }
    query = "&".join(f"{_quote(k)}={_quote(v)}" for k, v in sorted(params.items()))
    digest = hmac.new(
        f"{secret}&".encode(), f"POST&%2F&{_quote(query)}".encode(), hashlib.sha1
    ).digest()
    return {**params, "Signature": base64.b64encode(digest).decode()}


class Unanswered(RuntimeError):
    """Alibaba gave no answer, so the call may or may not have happened."""


def _https(region: str, action: str, **fields) -> dict:
    params = signed_params(
        action,
        fields,
        key_id=settings.CLOUD_AGENT_ALIYUN_ECS_ACCESS_KEY_ID,
        secret=settings.CLOUD_AGENT_ALIYUN_ECS_ACCESS_KEY_SECRET,
        region=region,
    )
    try:
        reply = httpx.post(f"https://ecs.{region}.aliyuncs.com/", data=params, timeout=30)
        body = reply.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise Unanswered(f"{action}: {type(exc).__name__}") from None
    if reply.is_error:
        # Alibaba's message can quote request fields, so only its code is reported.
        raise RuntimeError(f"{action}: {body.get('Code', reply.status_code)}")
    return body


def _cli(region: str, action: str, **fields) -> dict:
    args = ["aliyun", "ecs", action, "--profile", settings.CLOUD_AGENT_ALIYUN_ECS_CLI_PROFILE]
    args += ["--RegionId", region]
    for key, value in fields.items():
        args += [f"--{key}", str(value)]
    done = subprocess.run(args, text=True, capture_output=True, timeout=60, check=False)
    if done.returncode:
        try:
            code = json.loads(done.stderr or done.stdout)["error_code"]
        except (ValueError, KeyError, TypeError):
            raise Unanswered(f"{action}: CliError") from None
        raise RuntimeError(f"{action}: {code}")
    return json.loads(done.stdout)


def _retry_reads(call: Callable[..., dict]) -> Callable[..., dict]:
    """A dropped connection must not fail a whole start. Only reads are safe to repeat."""

    def run(action: str, **fields) -> dict:
        for wait in (2, 5) if action.startswith("Describe") else ():
            try:
                return call(action, **fields)
            except Unanswered:
                time.sleep(wait)
        return call(action, **fields)

    return run


def ecs_call(region: str | None = None) -> Callable[..., dict]:
    """Calls in ``region``: a computer's own, or the one new computers start in."""
    region = region or settings.CLOUD_AGENT_ALIYUN_ECS_REGION
    if settings.CLOUD_AGENT_ALIYUN_ECS_CLI_PROFILE:
        if settings.APP_ENV in {"staging", "production"}:
            raise ValueError("The Alibaba CLI profile is for local development only")
        return _retry_reads(partial(_cli, region))
    if not (
        settings.CLOUD_AGENT_ALIYUN_ECS_ACCESS_KEY_ID
        and settings.CLOUD_AGENT_ALIYUN_ECS_ACCESS_KEY_SECRET
    ):
        raise ValueError("Alibaba ECS credentials are not configured")
    return _retry_reads(partial(_https, region))
