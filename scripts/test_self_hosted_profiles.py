"""Exercise optional profiles in an isolated, disposable Compose project.

Run on a trusted Docker host with ports 3478, 49160-49179 and 28xxx-29xxx free.
uv run --no-project --with aioice==0.15.1 --with httpx python scripts/test_self_hosted_profiles.py
"""

import asyncio
import json
import os
import subprocess
import tempfile
import time
from pathlib import Path
from uuid import uuid4

import httpx
from aioice.turn import create_turn_endpoint
from init_self_hosted import initialize

ROOT = Path(__file__).resolve().parents[1]
API = "http://localhost:29090"
AUTH = "http://localhost:28000"


async def check_relay(compose):
    # Use the real device gateway's settings and signer. The secret stays in the gateway.
    credentials = compose(
        "exec",
        "-T",
        "device-gateway",
        "python",
        "-c",
        "import json; from src.config import settings; from src.infra.turn import mint_turn_credentials; "
        "print(json.dumps(mint_turn_credentials('probe', settings.CLOUD_SCREEN_TURN_SECRET, ttl_seconds=120)))",
        stdout=subprocess.PIPE,
    ).stdout
    user, password = json.loads(credentials.splitlines()[-1])
    for transport in ("udp", "tcp"):
        endpoint, _ = await asyncio.wait_for(
            create_turn_endpoint(
                asyncio.DatagramProtocol,
                ("127.0.0.1", 3478),
                user,
                password,
                lifetime=60,
                transport=transport,
            ),
            timeout=15,
        )
        try:
            ip, port = endpoint.get_extra_info("sockname")
            assert ip == "127.0.0.1" and 49160 <= port <= 49179
            print(f"TURN allocation over {transport} passed")
        finally:
            endpoint.close()
            await asyncio.sleep(0.2)


def check_workbench(anon, compose):
    with httpx.Client(timeout=60, trust_env=False) as client:
        caps = (
            client.get(API + "/.well-known/puppyone")
            .raise_for_status()
            .json()["capabilities"]
        )
        assert caps["cloudComputers"] and caps["screenRelay"] and not caps["billing"]
        assert caps["personalComputers"] and caps["inference"] == "native"
        if os.getenv("PUPPYONE_WEB_CONTEXT"):
            projected = client.get("http://localhost:23000/api/deployment").raise_for_status().json()
            assert projected == {"schemaVersion": 1, "capabilities": caps}
            print("web capability projection passed", flush=True)
        signup = (
            client.post(
                AUTH + "/auth/v1/signup",
                headers={"apikey": anon},
                json={
                    "email": f"acceptance-{uuid4().hex}@example.com",
                    "password": uuid4().hex,
                },
            )
            .raise_for_status()
            .json()
        )
        token = signup["access_token"]
        client.headers["Authorization"] = f"Bearer {token}"
        api = API + "/api/v1"
        org = (
            client.post(api + "/auth/initialize")
            .raise_for_status()
            .json()["data"]["org_id"]
        )
        # Exercise actual registration + membership from the isolated Supabase stack.
        compose(
            "exec", "-T", "device-gateway", "python", "-c",
            "import sys, asyncio; from src.platform.workspace.desktop_access import "
            "personal_screen_entitled, check_desktop_entitled; "
            "user, org, outsider = sys.argv[1:]; assert personal_screen_entitled(user); "
            "assert not personal_screen_entitled(outsider); "
            "assert asyncio.run(check_desktop_entitled(user_id=user, org_id=org))[0]; "
            "assert not asyncio.run(check_desktop_entitled(user_id=user, org_id=outsider))[0]; "
            "print('Screen membership and outsider denial passed')",
            signup["user"]["id"], org, str(uuid4()),
        )
        project = (
            client.post(
                api + "/projects/",
                headers={"Idempotency-Key": str(uuid4())},
                json={"name": "Acceptance", "org_id": org},
            )
            .raise_for_status()
            .json()["data"]["id"]
        )
        client.post(
            f"{api}/content/{project}/write",
            json={
                "path": "check.md",
                "content": "self-hosted",
                "node_type": "markdown",
            },
        ).raise_for_status()
        url = f"{api}/projects/{project}/workbench"
        workspace = client.post(url).raise_for_status().json()
        for _ in range(60):
            if workspace.get("state") == "running":
                files = (
                    client.get(
                        url + "/files",
                        params={
                            "generation": workspace["generation"],
                        },
                    )
                    .raise_for_status()
                    .json()
                )
                assert any(
                    e["name"] == "check.md" and e["size"] == 11
                    for e in files["entries"]
                )
                print(
                    "Sign-in, project write, allocation and native file listing passed"
                )
                return
            if workspace.get("state") in {"failed", "error"}:
                break
            time.sleep(2)
            workspace = client.get(url).raise_for_status().json()["workspace"] or {}
        raise RuntimeError(f"Workbench did not start ({workspace.get('state')})")


def main(directory):
    env = directory / "compose.env"
    initialize(env)
    project = "puppy-profiles-" + uuid4().hex[:12]
    image = project + ":workbench"
    values = dict(line.split("=", 1) for line in env.read_text().splitlines())
    values.update(
        SUPABASE_API_PORT="28000",
        BACKEND_PORT="29090",
        FRONTEND_PORT="23000",
        DATABASE_PORT="25432",
        MINIO_CONSOLE_PORT="29001",
        MCP_PORT="23090",
        WORKSPACE_SSH_PORT="22222",
        TURN_PUBLIC_IP="127.0.0.1",
        WORKSPACE_IMAGE=image,
    )
    env.write_text("".join(f"{k}={v}\n" for k, v in values.items()))
    # Shell exports take precedence over --env-file. Keep this fixture independent.
    environment = {k: v for k, v in os.environ.items() if k not in values}
    probe = directory / "loopback.yml"
    probe.write_text("""services:
  coturn:
    ports: !override
      - "127.0.0.1:3478:3478/udp"
      - "127.0.0.1:3478:3478/tcp"
      - "127.0.0.1:49160-49179:49160-49179/udp"
""")

    def compose(*args, **kw):
        return subprocess.run(
            [
                "docker",
                "compose",
                "--project-name",
                project,
                "--env-file",
                str(env),
                "-f",
                "docker/docker-compose.yml",
                "-f",
                "docker/compose.compute.yml",
                "-f",
                "docker/compose.screen.yml",
                "-f",
                str(probe),
                *args,
            ],
            cwd=ROOT,
            env=environment,
            check=True,
            timeout=900,
            **kw,
        )

    try:
        compose("build", "api", "minio", "migrate")
        subprocess.run(
            [
                "docker",
                "build",
                "-t",
                image,
                "-f",
                "backend/agent-worker/Dockerfile.workspace",
                "backend/agent-worker",
            ],
            cwd=ROOT,
            timeout=900,
            check=True,
        )
        up = ("up", "-d", "--wait", "--wait-timeout", "240")
        compose(*up, "compute-engine", "coturn")
        with subprocess.Popen(
            ["docker", "save", image], stdout=subprocess.PIPE
        ) as stream:
            compose(
                "exec", "-T", "compute-engine", "docker", "load", stdin=stream.stdout
            )
            if stream.wait(timeout=60):
                raise RuntimeError("Workspace image export failed")
        compose(*up, "api", "agent-worker", "ssh-gateway")
        if os.getenv("PUPPYONE_WEB_CONTEXT"):
            compose("build", "web")
            compose(*up, "web")
        with (ROOT / "scripts/check_self_hosted_compute.py").open("rb") as script:
            compose("exec", "-T", "agent-worker", "python", "-", stdin=script)
        asyncio.run(check_relay(compose))
        check_workbench(values["ANON_KEY"], compose)
    finally:
        compose("down", "--volumes", "--remove-orphans")
        subprocess.run(["docker", "image", "rm", image], check=False, timeout=60)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        main(Path(directory))
