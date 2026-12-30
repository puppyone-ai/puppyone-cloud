"""Shared immutable image verification, registry publication and Railway pinning for Sprites."""

from __future__ import annotations

import ast
import json
import re
import subprocess
import urllib.error
import urllib.request
from pathlib import Path

RAILWAY_API = "https://backboard.railway.com/graphql/v2"
MANIFEST = "/opt/puppyone-agent/runtime-manifest.json"
CONTRACT = (
    Path(__file__).resolve().parents[1] / "src/platform/workspace/execution/runtime_contract.py"
)
PROFILES_FILE = Path(__file__).resolve().parents[1] / "agent-worker/sandbox-profiles.json"
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
SPRITES_IMAGE_VARIABLE = "CLOUD_AGENT_SPRITES_IMAGE"


class ReleaseError(RuntimeError):
    pass


def expected_contract(path: Path = CONTRACT) -> dict:
    """Protocol constants from the backend source, without importing the app."""
    values = {}
    for node in ast.parse(path.read_text()).body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1:
            name = getattr(node.targets[0], "id", None)
            if name in {"RUNTIME_PROTOCOL", "FILE_PROTOCOL", "REQUIRED_CAPABILITIES"}:
                values[name] = ast.literal_eval(node.value)
    if set(values) != {"RUNTIME_PROTOCOL", "FILE_PROTOCOL", "REQUIRED_CAPABILITIES"}:
        raise ReleaseError("Runtime contract constants not found")
    return values


def check_manifest(manifest: dict, contract: dict, profile: str = "base") -> str:
    """Return the build id when the image implements this backend's contract."""
    build_id = manifest.get("build_id")
    if not isinstance(build_id, str) or not re.fullmatch(r"[a-f0-9]{64}", build_id):
        raise ReleaseError("Image runtime manifest has no valid build_id")
    if (
        type(manifest.get("runtime_protocol")) is not int
        or manifest["runtime_protocol"] != contract["RUNTIME_PROTOCOL"]
    ):
        raise ReleaseError("Image runtime protocol differs from the backend")
    if (
        type(manifest.get("file_protocol")) is not int
        or manifest["file_protocol"] != contract["FILE_PROTOCOL"]
    ):
        raise ReleaseError("Image file protocol differs from the backend")
    features = manifest.get("capabilities")
    if not isinstance(features, list) or not all(isinstance(item, str) for item in features):
        raise ReleaseError("Invalid image capability list")
    missing = set(contract["REQUIRED_CAPABILITIES"]) - set(features)
    if missing:
        raise ReleaseError("Image lacks required capabilities: " + ", ".join(sorted(missing)))
    if manifest.get("profile", "base") != profile:
        raise ReleaseError("Image was built for another sandbox profile")
    declared = json.loads(PROFILES_FILE.read_text()).get(profile, {}).get("capabilities", [])
    lacking = set(declared) - set(manifest.get("capabilities") or [])
    if lacking:
        raise ReleaseError("Image lacks profile capabilities: " + ", ".join(sorted(lacking)))
    return build_id


def run(*command: str, input_text: str | None = None) -> str:
    result = subprocess.run(command, input=input_text, capture_output=True, text=True, timeout=1800)
    if result.returncode:
        raise ReleaseError(f"{command[0]} {command[1]} failed: {result.stderr.strip()[-300:]}")
    return result.stdout


def read_manifest(image: str) -> dict:
    return json.loads(
        run("docker", "run", "--rm", "--network=none", "--entrypoint", "cat", image, MANIFEST)
    )


def remote_digest(reference: str) -> str | None:
    result = subprocess.run(
        ["docker", "buildx", "imagetools", "inspect", reference, "--format", "{{json .Manifest}}"],
        capture_output=True,
        text=True,
        timeout=300,
    )
    if result.returncode:
        return None
    digest = json.loads(result.stdout).get("digest", "")
    return digest if DIGEST.fullmatch(digest) else None


def publish(image: str, repository: str, build_id: str) -> tuple[str, bool]:
    """Return (pinned reference, newly pushed)."""
    tag = f"{repository}:build-{build_id}"
    existing = remote_digest(tag)
    if existing:
        return f"{repository}@{existing}", False
    run("docker", "tag", image, tag)
    run("docker", "push", tag)
    pushed = remote_digest(tag)
    if not pushed:
        raise ReleaseError("Pushed image digest could not be resolved")
    return f"{repository}@{pushed}", True


class Railway:
    def __init__(
        self,
        token: str,
        project: str,
        environment: str,
        opener=urllib.request.urlopen,
        variable: str = SPRITES_IMAGE_VARIABLE,
    ):
        self.token, self.project, self.environment, self.opener = (
            token,
            project,
            environment,
            opener,
        )
        self.variable = variable

    def query(self, query: str, variables: dict) -> dict:
        request = urllib.request.Request(
            RAILWAY_API,
            data=json.dumps({"query": query, "variables": variables}).encode(),
            headers={
                "Project-Access-Token": self.token,
                "Content-Type": "application/json",
                "User-Agent": "puppyone-sandbox-image-release",
            },
        )
        try:
            body = json.loads(self.opener(request, timeout=60).read())
        except urllib.error.HTTPError as error:
            raise ReleaseError(f"Railway API HTTP {error.code}") from error
        if body.get("errors"):
            raise ReleaseError("Railway API rejected the request")
        return body["data"]

    def pinned(self, service: str) -> str | None:
        data = self.query(
            "query($p:String!,$e:String!,$s:String!){variables(projectId:$p,environmentId:$e,serviceId:$s)}",
            {"p": self.project, "e": self.environment, "s": service},
        )
        return (data.get("variables") or {}).get(self.variable)

    def pin(self, service: str, reference: str) -> None:
        self.query(
            "mutation($i:VariableCollectionUpsertInput!){variableCollectionUpsert(input:$i)}",
            {
                "i": {
                    "projectId": self.project,
                    "environmentId": self.environment,
                    "serviceId": service,
                    "skipDeploys": True,
                    "variables": {self.variable: reference},
                }
            },
        )


def pin_all(
    railway: Railway | None, services: list[str], reference: str, *, same_repository: bool = False
) -> dict:
    if railway is None:
        return {"state": "not_configured", "services": {}}
    result = {}
    for service in services:
        previous = railway.pinned(service)
        if same_repository:
            # Never enroll a service or change its registry or credentials.
            # Only replace a literal digest in the existing base repository.
            repo, _, digest = (previous or "").partition("@")
            if repo != reference.partition("@")[0] or not DIGEST.fullmatch(digest):
                continue
        if previous == reference:
            result[service] = {"changed": False}
            continue
        railway.pin(service, reference)
        if railway.pinned(service) != reference:
            raise ReleaseError("Railway did not store the pinned image")
        result[service] = {"changed": True, "previous": previous}
    return {"state": "pinned", "services": result}
