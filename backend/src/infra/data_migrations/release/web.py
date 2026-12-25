"""Select a verified PuppyOne Web tree and check the public Railway endpoint."""

from __future__ import annotations

import json
import os
import re
import sys
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

REPO = "puppyone-ai/puppyone"
BRANCHES = {"staging": "qubits", "production": "main"}
ORIGINS = {"staging": "https://qubits-try.puppyone.ai", "production": "https://try.puppyone.ai"}


def get_json(url, *, token=None):
    request = Request(
        url, headers={"User-Agent": "PuppyOne-Web-release", "Cache-Control": "no-cache"}
    )
    if token:
        request.add_unredirected_header("Authorization", f"Bearer {token}")
    for attempt in range(4):
        try:
            with urlopen(request, timeout=20) as response:
                return json.load(response)
        except HTTPError as error:
            if error.code not in (408, 429, 500, 502, 503, 504) or attempt == 3:
                raise
        except OSError:
            if attempt == 3:
                raise
        time.sleep(2**attempt)


def github(path):
    url = f"https://api.github.com/repos/{REPO}/{path}"
    token = os.environ.get("WEB_GITHUB_TOKEN")
    try:
        return get_json(url, token=token)
    except HTTPError as error:
        # The Actions installation may have no cross-repository access.
        # Only the same public PuppyOne resource may be retried anonymously.
        if not token or error.code not in (401, 403, 404):
            raise
        return get_json(url)


def web_tree(sha):
    tree = github(f"git/trees/{sha}")
    return next(
        item["sha"] for item in tree["tree"] if item["path"] == "web" and item["type"] == "tree"
    )


def resolve(environment):
    """A path-filtered workflow may not run on a Desktop-only branch update."""
    branch = BRANCHES[environment]
    head = github(f"commits/{branch}")["sha"]
    runs = github("actions/workflows/web-client.yml/runs?event=push&per_page=50")["workflow_runs"]
    # Only a successful push on the target branch or the exact same commit
    # tested on its paired branch can qualify. Never take an arbitrary PR SHA.
    for run in runs:
        revision = run["head_sha"]
        if run["head_branch"] not in BRANCHES.values():
            continue
        if revision != head and run["head_branch"] != branch:
            continue
        if run["conclusion"] != "success":
            break
        if revision == head or web_tree(revision) == web_tree(head):
            if not re.fullmatch("[0-9a-f]{40}", revision):
                raise ValueError("Invalid Web commit")
            return revision
        break
    raise RuntimeError(f"No successful Web Client check for {REPO}@{branch} ({head})")


def current(origin):
    body = get_json(origin.rstrip("/") + "/api/health")
    return body.get("webRevision") if body["status"] == "ok" else None


def verify(origin, revision, attempts=12):
    for attempt in range(attempts):
        try:
            if current(origin) == revision:
                return
        except (OSError, ValueError, KeyError):
            pass
        if attempt + 1 < attempts:
            time.sleep(5)
    raise RuntimeError(f"Public Web health did not confirm {revision}")


def sync(environment, revision):
    from src.infra.data_migrations.release.railway import Railway

    config = json.loads(os.environ["RELEASE_CONFIG_JSON"])
    if config["environment"] != environment or resolve(environment) != revision:
        raise ValueError("Web target changed while queued")
    railway = config["railway"]
    # No backend service or database operation is reachable from this job.
    railway["services"] = {"frontend": railway["services"]["frontend"]}
    client = Railway(railway, config["railway_token"], web_revision=revision)
    client.preflight()
    client.deploy(revision)
    verify(ORIGINS[environment], revision)


def plan():
    targets = []
    for environment, origin in ORIGINS.items():
        try:
            revision = resolve(environment)
        except RuntimeError as error:
            # A push still in CI must not block the other environment.
            print(f"::warning::{error}")
            continue
        if current(origin) != revision:
            targets.append({"environment": environment, "revision": revision})
    return targets


if __name__ == "__main__":
    action = sys.argv[1]
    if action == "sync":
        sync(sys.argv[2], os.environ["RELEASE_WEB_REVISION"])
    elif action == "resolve":
        sha = resolve(sys.argv[2])
        print(f"{REPO}@{sha} /web")
        with open(os.environ["GITHUB_OUTPUT"], "a") as outputs:
            print(f"revision={sha}", file=outputs)
    elif action == "plan":
        with open(os.environ["GITHUB_OUTPUT"], "a") as outputs:
            print("targets=" + json.dumps(plan()), file=outputs)
    else:
        raise ValueError("Unknown Web command")
