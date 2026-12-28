"""Generate one installation's long-lived credentials, never overwrite an existing file."""

import argparse
import base64
import hashlib
import hmac
import json
import os
import secrets
import subprocess
import tempfile
import time
from pathlib import Path

DOCKER = Path(__file__).resolve().parents[1] / "docker"


def encode(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def api_key(role: str, secret: str) -> str:
    header = encode(b'{"alg":"HS256","typ":"JWT"}')
    payload = encode(
        json.dumps(
            {
                "iss": "supabase-demo",
                "role": role,
                "exp": int(time.time()) + 315360000,
            }
        ).encode()
    )
    message = f"{header}.{payload}"
    return f"{message}.{encode(hmac.new(secret.encode(), message.encode(), hashlib.sha256).digest())}"


def ssh_key() -> tuple[str, str]:
    with tempfile.TemporaryDirectory() as tmp:
        key = Path(tmp) / "ca"
        subprocess.run(
            [
                "ssh-keygen",
                "-q",
                "-t",
                "ed25519",
                "-C",
                "puppyone",
                "-N",
                "",
                "-f",
                str(key),
            ],
            check=True,
        )
        return (
            "base64:" + base64.b64encode(key.read_bytes()).decode("ascii"),
            key.with_suffix(".pub").read_text().strip(),
        )


def credentials() -> dict[str, str]:
    values = {
        key: secrets.token_hex(32)
        for key in (
            "JWT_SECRET",
            "MCP_TOKEN_SECRET",
            "INTERNAL_API_SECRET",
            "ACCESS_CREDENTIAL_HASH_SECRET",
            "HOST_GATEWAY_INTERNAL_SECRET",
            "POSTGRES_PASSWORD",
            "S3_SECRET_KEY",
            "MANAGED_AI_MODEL_TOKEN_SECRET",
            "CLOUD_SCREEN_TURN_SECRET",
        )
    }
    host_key, public = ssh_key()
    return {
        **values,
        "APP_ENV": "production",
        "S3_ACCESS_KEY": secrets.token_hex(10),
        "ANON_KEY": api_key("anon", values["JWT_SECRET"]),
        "SERVICE_ROLE_KEY": api_key("service_role", values["JWT_SECRET"]),
        "HOST_SSH_CA_PRIVATE_KEY": ssh_key()[0],
        "WORKSPACE_SSH_HOST_KEY": host_key,
        "WORKSPACE_SSH_PUBLIC_HOST_KEY": public,
    }


def initialize(path: Path) -> None:
    values = dict(
        line.split("=", 1)
        for line in (DOCKER / ".env.example").read_text().splitlines()
        if line and not line.startswith("#")
    )
    values.update(credentials())
    data = "".join(f"{k}={v}\n" for k, v in values.items())
    with os.fdopen(
        os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w"
    ) as f:
        f.write(data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=DOCKER / ".env")
    try:
        initialize(parser.parse_args().output)
    except FileExistsError:
        parser.error(
            "Already initialized. Keep the original credentials with this database."
        )
