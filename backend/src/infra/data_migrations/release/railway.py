"""Railway boundary for an explicitly configured environment and service inventory.

No secret enumeration, automatic service discovery, or latest-branch deployment.
The coordinator owns deployment in one of two source modes:

- commit: services stay connected to the repository with autodeploy disabled;
  Railway builds the exact candidate commit for each service.
- image: services run published images at verified digests.
Web always uses the verified PuppyOne commit in both environments.
"""

from __future__ import annotations

import re
import time
from collections.abc import Callable

import httpx

from .web import REPO as WEB_REPO


class Railway:
    STOPPED = frozenset({"REMOVED", "FAILED", "CRASHED", "SKIPPED"})

    @classmethod
    def live(cls, deployment: dict | None) -> bool:
        """Railway keeps a stopped deployment at SUCCESS and only sets deploymentStopped."""
        return (
            bool(deployment)
            and deployment["status"] not in cls.STOPPED
            and not deployment.get("deploymentStopped")
        )

    def __init__(
        self,
        config: dict,
        token: str,
        *,
        client=None,
        web_revision: str | None = None,
        sleep: Callable = time.sleep,
        clock: Callable = time.monotonic,
    ):
        self.web_revision = web_revision
        self.config, self.sleep, self.clock = config, sleep, clock
        self.client = client or httpx.Client(
            base_url="https://backboard.railway.com/graphql/v2",
            headers={"Project-Access-Token": token},
            timeout=30,
            trust_env=False,
        )

    def query(self, query: str, variables: dict) -> dict:
        response = self.client.post("", json={"query": query, "variables": variables})
        response.raise_for_status()
        body = response.json()
        if body.get("errors"):
            raise RuntimeError("Railway release request failed")
        return body["data"]

    def preflight(self, images: dict[str, str] | None = None) -> dict:
        actual = {}
        for role, service in self.config["services"].items():
            data = self.query(
                "query($p:String!,$e:String!,$s:String!){"
                "serviceInstanceAutoDeployStatus(projectId:$p,environmentId:$e,serviceId:$s){enabled}"
                "serviceInstance(environmentId:$e,serviceId:$s){rootDirectory source{repo image} latestDeployment{id status meta}}}",
                {
                    "p": self.config["project_id"],
                    "e": self.config["environment_id"],
                    "s": service["id"],
                },
            )
            if data["serviceInstanceAutoDeployStatus"]["enabled"] is not False:
                raise ValueError(
                    "Independent Railway autodeploy must be disabled before coordinator activation"
                )
            instance = data["serviceInstance"]
            source = instance.get("source") or {}
            if role == "frontend":
                self._require_web_source(instance)
            elif images:
                repository = images[role].split("@", 1)[0]
                if source.get("repo") or not (source.get("image") or "").startswith(
                    repository + "@"
                ):
                    raise ValueError("Release service must run the published release image")
            elif source.get("repo") != "puppyone-ai/puppyone-cloud":
                raise ValueError(
                    "Release service must remain connected to the candidate repository"
                )
            deployment = instance["latestDeployment"]
            if deployment and deployment["status"] not in self.STOPPED | {"SUCCESS"}:
                raise ValueError("An unmanaged deployment is already in progress")
            actual[role] = deployment
        return actual

    def deployments(self, service: str) -> list[dict]:
        # Enumerate all live versions, including an old overlapping deployment.
        records, cursor = [], None
        while True:
            data = self.query(
                "query($i:DeploymentListInput!,$a:String){deployments(input:$i,first:100,after:$a){"
                "edges{node{id status meta deploymentStopped}} pageInfo{hasNextPage endCursor}}}",
                {
                    "i": {
                        "environmentId": self.config["environment_id"],
                        "serviceId": service,
                        "status": {"notIn": sorted(self.STOPPED)},
                    },
                    "a": cursor,
                },
            )["deployments"]
            records.extend(edge["node"] for edge in data["edges"] if self.live(edge["node"]))
            if not data["pageInfo"]["hasNextPage"]:
                return records
            cursor = data["pageInfo"]["endCursor"]

    def stop(self, roles: list[str]) -> dict:
        stopped = []
        for role in roles:
            service = self.config["services"][role]["id"]
            for deployment in self.deployments(service):
                if not self.query(
                    "mutation($id:String!){deploymentStop(id:$id)}", {"id": deployment["id"]}
                )["deploymentStop"]:
                    raise RuntimeError("Railway did not accept the stop request")
                stopped.append(deployment["id"])
        deadline = self.clock() + self.config.get("stop_timeout_seconds", 600)
        while self.clock() < deadline:
            if all(not self.deployments(self.config["services"][role]["id"]) for role in roles):
                return {"deployment_ids": stopped, "provider_confirmed_stopped": True}
            self.sleep(2)
        raise TimeoutError("Old Railway deployments did not stop")

    @staticmethod
    def _matches(meta: dict | None, source: str, image: str | None, *, web=False) -> bool:
        meta = meta or {}
        if web and (meta.get("repo") != WEB_REPO or meta.get("rootDirectory") != "/web"):
            return False
        if image is None:
            return meta.get("commitHash") == source
        return meta.get("image") == image and meta.get("imageDigest") == image.split("@", 1)[1]

    def _require_web_source(self, instance: dict) -> None:
        if not re.fullmatch("[a-f0-9]{40}", self.web_revision or ""):
            raise ValueError("Expected a verified PuppyOne Web commit")
        source = instance.get("source") or {}
        if (
            source.get("repo") != WEB_REPO
            or source.get("image")
            or instance.get("rootDirectory") != "/web"
        ):
            raise ValueError("Web must use puppyone-ai/puppyone /web")

    def deploy(self, source: str, images: dict[str, str] | None = None) -> dict:
        expected = {}
        targets = {}
        for role, service in self.config["services"].items():
            web = role == "frontend"
            revision = self.web_revision if web else source
            image = images[role] if images and not web else None
            targets[role] = (revision, image, web)
            instance = self.query(
                "query($e:String!,$s:String!){serviceInstance(environmentId:$e,serviceId:$s){rootDirectory source{repo image} latestDeployment{id status meta deploymentStopped}}}",
                {"e": self.config["environment_id"], "s": service["id"]},
            )["serviceInstance"]
            if web:
                self._require_web_source(instance)
            data = instance["latestDeployment"]
            # A stopped deployment of the same source is not running; redeploy it.
            if (
                self.live(data)
                and data["status"] == "SUCCESS"
                and self._matches(data.get("meta"), revision, image, web=web)
            ):
                expected[role] = data["id"]
                continue
            if image is None:
                deployment_id = self.query(
                    "mutation($e:String!,$s:String!,$sha:String!){serviceInstanceDeployV2(environmentId:$e,serviceId:$s,commitSha:$sha)}",
                    {"e": self.config["environment_id"], "s": service["id"], "sha": revision},
                )["serviceInstanceDeployV2"]
            else:
                update = {"source": {"image": image}}
                if self.config.get("registry_credentials"):
                    update["registryCredentials"] = self.config["registry_credentials"]
                self.query(
                    "mutation($s:String!,$e:String!,$i:ServiceInstanceUpdateInput!){serviceInstanceUpdate(serviceId:$s,environmentId:$e,input:$i)}",
                    {"s": service["id"], "e": self.config["environment_id"], "i": update},
                )
                deployment_id = self.query(
                    "mutation($e:String!,$s:String!){serviceInstanceDeployV2(environmentId:$e,serviceId:$s)}",
                    {"e": self.config["environment_id"], "s": service["id"]},
                )["serviceInstanceDeployV2"]
            if not isinstance(deployment_id, str) or not deployment_id:
                raise RuntimeError("Railway did not accept the candidate deployment")
            expected[role] = deployment_id
        deadline = self.clock() + self.config.get("deploy_timeout_seconds", 1800)
        while self.clock() < deadline:
            complete = True
            for role, deployment_id in expected.items():
                revision, image, web = targets[role]
                deployment = self.query(
                    "query($id:String!){deployment(id:$id){id status meta deploymentStopped}}",
                    {"id": deployment_id},
                )["deployment"]
                if not deployment:
                    complete = False
                elif deployment["status"] in self.STOPPED:
                    raise RuntimeError("Candidate deployment failed")
                elif deployment["status"] != "SUCCESS" or not self.live(deployment):
                    # A queued candidate can carry deploymentStopped until it starts.
                    complete = False
                elif deployment["id"] != deployment_id or not self._matches(
                    deployment.get("meta"), revision, image, web=web
                ):
                    raise RuntimeError(
                        "Candidate deployment source differs from the requested release"
                    )
            if complete:
                return expected
            self.sleep(3)
        raise TimeoutError("Candidate deployments did not become ready")
