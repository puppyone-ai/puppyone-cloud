"""Auditable authorization contract for every Project-scoped HTTP route.

The manifest is intentionally independent from router implementation. CI
compares it with FastAPI's route table so a newly-added Project endpoint cannot
ship without an explicit Human Project action or Machine RuntimeGrant class.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum

from src.shared_types.grants import ProjectAction


class AuthorizationPlane(StrEnum):
    HUMAN_PROJECT = "human_project"
    HUMAN_RESOURCE_OWNER = "human_resource_owner"
    MACHINE_RUNTIME = "machine_runtime"


@dataclass(frozen=True, slots=True)
class RouteAuthorizationContract:
    plane: AuthorizationPlane
    action: ProjectAction | str


def _human(action: ProjectAction) -> RouteAuthorizationContract:
    return RouteAuthorizationContract(AuthorizationPlane.HUMAN_PROJECT, action)


def _runtime(action: str) -> RouteAuthorizationContract:
    return RouteAuthorizationContract(AuthorizationPlane.MACHINE_RUNTIME, action)


def _owner(action: str) -> RouteAuthorizationContract:
    return RouteAuthorizationContract(
        AuthorizationPlane.HUMAN_RESOURCE_OWNER, action
    )


PROJECT_ROUTE_AUTHORIZATION: dict[
    tuple[str, str], RouteAuthorizationContract
] = {
    # Project control plane.
    ("GET", "/api/v1/projects/{project_id}"): _human(ProjectAction.PROJECT_READ),
    ("GET", "/api/v1/projects/{project_id}/authorization"): _human(ProjectAction.PROJECT_READ),
    ("GET", "/api/v1/projects/{project_id}/dashboard/resources"): _human(ProjectAction.PROJECT_READ),
    ("GET", "/api/v1/projects/{project_id}/readiness"): _human(ProjectAction.PROJECT_READ),
    ("GET", "/api/v1/projects/{project_id}/git-view/health"): _human(ProjectAction.PROJECT_READ),
    ("POST", "/api/v1/projects/{project_id}/git-view/rebuild-cache"): _human(ProjectAction.PROJECT_MANAGE),
    ("PUT", "/api/v1/projects/{project_id}"): _human(ProjectAction.PROJECT_MANAGE),
    ("DELETE", "/api/v1/projects/{project_id}"): _human(ProjectAction.PROJECT_DELETE),
    (
        "POST",
        "/api/v1/projects/{project_id}/initialization/abandon",
    ): _owner("project_initialization.operation_owner"),
    ("POST", "/api/v1/projects/{project_id}/seed"): _human(ProjectAction.CONTENT_WRITE),
    ("GET", "/api/v1/projects/{project_id}/members"): _human(ProjectAction.MEMBERS_READ),
    ("POST", "/api/v1/projects/{project_id}/members"): _human(ProjectAction.MEMBERS_MANAGE),
    ("PUT", "/api/v1/projects/{project_id}/members/{target_user_id}/role"): _human(ProjectAction.MEMBERS_MANAGE),
    ("DELETE", "/api/v1/projects/{project_id}/members/{target_user_id}"): _human(ProjectAction.MEMBERS_MANAGE),
    ("GET", "/api/v1/projects/{project_id}/share"): _human(ProjectAction.SHARE_MANAGE),
    ("POST", "/api/v1/projects/{project_id}/share/rotate"): _human(ProjectAction.SHARE_MANAGE),

    # A human ProjectGrant may mint a user-owned credential for one exact Git
    # target. The credential is a data-plane principal, not a local checkout.
    ("POST", "/api/v1/projects/{project_id}/git-credentials"): _human(ProjectAction.CONTENT_READ),

    # Private live workspace; the service also checks owner and generation.
    ("POST", "/api/v1/projects/{project_id}/workbench/files"): _human(ProjectAction.CONTENT_WRITE),
    ("GET", "/api/v1/projects/{project_id}/workbench"): _human(ProjectAction.CONTENT_READ),
    ("POST", "/api/v1/projects/{project_id}/workbench"): _human(ProjectAction.AGENT_RUN),
    ("GET", "/api/v1/projects/{project_id}/workbench/files"): _human(ProjectAction.CONTENT_READ),
    ("GET", "/api/v1/projects/{project_id}/workbench/file"): _human(ProjectAction.CONTENT_READ),
    ("PUT", "/api/v1/projects/{project_id}/workbench/file"): _human(ProjectAction.CONTENT_WRITE),
    ("GET", "/api/v1/projects/{project_id}/workbench/events"): _human(ProjectAction.CONTENT_READ),
    ("POST", "/api/v1/projects/{project_id}/workbench/sync"): _human(ProjectAction.CONTENT_WRITE),
    ("POST", "/api/v1/projects/{project_id}/workbench/sync/finish"): _human(ProjectAction.CONTENT_WRITE),
    ("POST", "/api/v1/projects/{project_id}/workbench/sync/abort"): _human(ProjectAction.CONTENT_WRITE),
    ("POST", "/api/v1/projects/{project_id}/workbench/publish"): _human(ProjectAction.CONTENT_WRITE),
    # The owner's own Cloud Computer: same authority as opening it.
    ("PUT", "/api/v1/projects/{project_id}/workbench/sandbox"): _human(ProjectAction.AGENT_RUN),
    ("POST", "/api/v1/projects/{project_id}/workbench/screen/session"): _human(ProjectAction.AGENT_RUN),
    ("GET", "/api/v1/projects/{project_id}/agent-compute"): _human(ProjectAction.AGENT_RUN),
    ("POST", "/api/v1/projects/{project_id}/agent-compute/open"): _human(ProjectAction.AGENT_RUN),
    ("GET", "/api/v1/projects/{project_id}/agent-compute/catalog"): _human(ProjectAction.AGENT_READ),
    ("GET", "/api/v1/projects/{project_id}/workbench/personal-agent"): _human(ProjectAction.AGENT_RUN),
    ("POST", "/api/v1/projects/{project_id}/workbench/personal-agent/open"): _human(ProjectAction.AGENT_RUN),

    # Owner-only web HTTP/SSE proxy to the caller's cloud computer Host (step 17c, 17g).
    ("GET", "/api/v1/projects/{project_id}/host/capabilities"): _human(ProjectAction.AGENT_READ),
    ("GET", "/api/v1/projects/{project_id}/host/sessions"): _human(ProjectAction.AGENT_READ),
    ("GET", "/api/v1/projects/{project_id}/host/sessions/{session_id}/events"): _human(ProjectAction.AGENT_READ),
    ("GET", "/api/v1/projects/{project_id}/host/sessions/{session_id}/runs"): _human(ProjectAction.AGENT_READ),
    ("POST", "/api/v1/projects/{project_id}/host/turns"): _human(ProjectAction.AGENT_RUN),
    ("GET", "/api/v1/projects/{project_id}/host/requests/{request_id}"): _human(ProjectAction.AGENT_READ),
    ("GET", "/api/v1/projects/{project_id}/host/runs/{run_id}"): _human(ProjectAction.AGENT_READ),
    ("GET", "/api/v1/projects/{project_id}/host/runs/{run_id}/events"): _human(ProjectAction.AGENT_READ),
    ("POST", "/api/v1/projects/{project_id}/host/runs/{run_id}/stop"): _human(ProjectAction.AGENT_RUN),
    ("POST", "/api/v1/projects/{project_id}/host/runs/{run_id}/approvals/{call_id:path}"): _human(ProjectAction.AGENT_RUN),
    ("POST", "/api/v1/projects/{project_id}/host/runs/{run_id}/questions/{question_id:path}"): _human(ProjectAction.AGENT_RUN),

    # A reviewed handoff never delegates the underlying device credential.
    ("POST", "/api/v1/projects/{project_id}/host/sessions/{session_id}/handoffs"): _human(ProjectAction.AGENT_RUN),
    ("GET", "/api/v1/projects/{project_id}/host/handoffs/{handoff_id}"): _human(ProjectAction.AGENT_READ),
    ("DELETE", "/api/v1/projects/{project_id}/host/handoffs/{handoff_id}"): _owner("host.handoff_author"),
    ("POST", "/api/v1/projects/{project_id}/host/handoffs/{handoff_id}/fork"): _human(ProjectAction.AGENT_RUN),

    # PuppyOne Host status reporting + read-only chat history (device owner) and cloud computer
    # chat-record persistence (device-signed Ed25519 requests scoped to chat-records; ADR-026).
    ("POST", "/api/v1/hosts/guests/{guest_id}/enrollment"): _owner("host.guest_owner"),
    ("PUT", "/api/v1/hosts/mobile-push"): _owner("host.installation_owner"),
    ("POST", "/api/v1/hosts/devices/{device_id}/sessions/status"): _owner("host.device_owner"),
    ("PUT", "/api/v1/hosts/devices/{device_id}/sessions/snapshot"): _owner("host.device_owner"),
    ("GET", "/api/v1/hosts/devices/{device_id}/chat-history/sessions"): _owner("host.device_owner"),
    ("GET", "/api/v1/hosts/devices/{device_id}/chat-history/sessions/{session_id}/events"): _owner("host.device_owner"),
    ("PUT", "/api/v1/hosts/devices/{device_id}/chat-records/sessions/{session_id}"): _runtime("host.device_chat_records"),
    ("GET", "/api/v1/hosts/devices/{device_id}/chat-records/sessions/{session_id}"): _runtime("host.device_chat_records"),
    ("PATCH", "/api/v1/hosts/devices/{device_id}/chat-records/sessions/{session_id}"): _runtime("host.device_chat_records"),
    ("DELETE", "/api/v1/hosts/devices/{device_id}/chat-records/sessions/{session_id}"): _runtime("host.device_chat_records"),
    ("POST", "/api/v1/hosts/devices/{device_id}/chat-records/sessions/{session_id}/archive"): _runtime("host.device_chat_records"),
    ("POST", "/api/v1/hosts/devices/{device_id}/chat-records/sessions/{session_id}/delete"): _runtime("host.device_chat_records"),
    ("GET", "/api/v1/hosts/devices/{device_id}/chat-records/sessions/{session_id}/events"): _runtime("host.device_chat_records"),
    ("POST", "/api/v1/hosts/devices/{device_id}/chat-records/sessions/{session_id}/events"): _runtime("host.device_chat_records"),

    # Content and History surfaces.
    # Managed Office sessions are resource-owner operations, not project grants.
    # Engine callbacks/source reads use scoped capability verification.
    ("GET", "/api/v1/office/sessions/{session_id}"): _owner("office.session_owner"),
    ("DELETE", "/api/v1/office/sessions/{session_id}"): _owner("office.session_owner"),
    ("POST", "/api/v1/office/sessions/{session_id}/force-save"): _owner("office.session_owner"),
    ("GET", "/api/v1/office/sessions/{session_id}/result"): _owner("office.session_owner"),
    ("GET", "/api/v1/office/engine/sessions/{session_id}/source/{filename}"): _runtime("office.source_capability"),
    ("POST", "/api/v1/office/engine/sessions/{session_id}/callback"): _runtime("office.callback_capability"),
    **{
        ("GET", f"/api/v1/content/{{project_id}}/{suffix}"): _human(action)
        for suffix, action in {
            "cat": ProjectAction.CONTENT_READ,
            "resource": ProjectAction.CONTENT_READ,
            "download": ProjectAction.CONTENT_READ,
            "inline": ProjectAction.CONTENT_READ,
            "ls": ProjectAction.CONTENT_READ,
            "raw": ProjectAction.CONTENT_READ,
            "stat": ProjectAction.CONTENT_READ,
            "tree": ProjectAction.CONTENT_READ,
            "commit-content": ProjectAction.HISTORY_READ,
            "commits": ProjectAction.HISTORY_READ,
            "commit-detail": ProjectAction.HISTORY_READ,
            "head": ProjectAction.HISTORY_READ,
            "diff": ProjectAction.HISTORY_READ,
        }.items()
    },
    ("GET", "/api/v1/content/{project_id}/refs"): _human(ProjectAction.CONTENT_READ),
    ("PUT", "/api/v1/content/{project_id}/head"): _human(ProjectAction.PROJECT_MANAGE),
    ("GET", "/api/v1/content/{project_id}/operations/{request_key}"): _human(ProjectAction.CONTENT_READ),
    ("POST", "/api/v1/content/{project_id}/download/sign"): _human(ProjectAction.CONTENT_READ),
    ("POST", "/api/v1/content/{project_id}/inline/sign"): _human(ProjectAction.CONTENT_READ),
    **{
        ("POST", f"/api/v1/content/{{project_id}}/{suffix}"): _human(ProjectAction.CONTENT_WRITE)
        for suffix in ("bulk-write", "mkdir", "mv", "rm", "write")
    },
    ("POST", "/api/v1/content/{project_id}/rollback"): _human(ProjectAction.HISTORY_RESTORE),

    # Runtime-surface administration.
    ("GET", "/api/v1/projects/{project_id}/scopes"): _human(ProjectAction.ACCESS_READ),
    ("POST", "/api/v1/projects/{project_id}/scopes"): _human(ProjectAction.SCOPE_MANAGE),
    ("PATCH", "/api/v1/projects/{project_id}/scopes/{scope_id}"): _human(ProjectAction.SCOPE_MANAGE),
    ("DELETE", "/api/v1/projects/{project_id}/scopes/{scope_id}"): _human(ProjectAction.SCOPE_MANAGE),
    ("POST", "/api/v1/projects/{project_id}/scopes/auto-suggest"): _human(ProjectAction.CONTENT_READ),
    ("GET", "/api/v1/projects/{project_id}/access-point"): _human(ProjectAction.ACCESS_READ),
    ("PATCH", "/api/v1/projects/{project_id}/access-point"): _human(ProjectAction.PROJECT_MANAGE),
    ("GET", "/api/v1/tools/by-project/{project_id}"): _human(ProjectAction.CONTENT_READ),

    # Git smart HTTP is the Machine data plane. These routes must never accept
    # Project roles as a substitute for their scoped RuntimeGrant.
    ("GET", "/git/{project_id}.git/refs"): _runtime("git.read"),
    ("GET", "/git/{project_id}.git/operations/{request_key}"): _runtime("git.read"),
    ("GET", "/git/{project_id}.git/health"): _runtime("git.health"),
    ("GET", "/git/{project_id}.git/info/refs"): _runtime("git.read"),
    ("POST", "/git/{project_id}.git/git-upload-pack"): _runtime("git.read"),
    ("POST", "/git/{project_id}.git/git-receive-pack"): _runtime("git.write"),
    ("POST", "/git/{project_id}.git/rebuild-cache"): _runtime("git.admin"),
    ("GET", "/git/{project_id}/scopes/{scope_id}.git/health"): _runtime("git.health"),
    ("GET", "/git/{project_id}/scopes/{scope_id}.git/info/refs"): _runtime("git.read"),
    ("POST", "/git/{project_id}/scopes/{scope_id}.git/git-upload-pack"): _runtime("git.read"),
    ("POST", "/git/{project_id}/scopes/{scope_id}.git/git-receive-pack"): _runtime("git.write"),
    ("POST", "/git/{project_id}/scopes/{scope_id}.git/rebuild-cache"): _runtime("git.admin"),
}

# Query/body/child-resource routes are listed as deliberately as path-scoped
# routes. A Project id need not appear in the URL for a route to cross a
# Project boundary: Agent, Tool, Integration, and other resource ids derive one.
PROJECT_ROUTE_AUTHORIZATION.update({
    # Public-link administration exposes Project content outside the tenant.
    # The opaque /p/{publish_key} reader is a separate public credential plane.
    ("POST", "/api/v1/publishes/"): _human(ProjectAction.SHARE_MANAGE),
    ("GET", "/api/v1/publishes/"): _human(ProjectAction.SHARE_MANAGE),
    ("PATCH", "/api/v1/publishes/{publish_id}"): _human(ProjectAction.SHARE_MANAGE),
    ("DELETE", "/api/v1/publishes/{publish_id}"): _human(ProjectAction.SHARE_MANAGE),

    # Legacy table facade over Project content.
    ("GET", "/api/v1/tables/"): _human(ProjectAction.CONTENT_READ),
    ("POST", "/api/v1/tables/"): _human(ProjectAction.CONTENT_WRITE),
    ("GET", "/api/v1/tables/{table_id}"): _human(ProjectAction.CONTENT_READ),
    ("PUT", "/api/v1/tables/{table_id}"): _human(ProjectAction.CONTENT_WRITE),
    ("DELETE", "/api/v1/tables/{table_id}"): _human(ProjectAction.CONTENT_WRITE),
    ("GET", "/api/v1/tables/{table_id}/data"): _human(ProjectAction.CONTENT_READ),
    ("POST", "/api/v1/tables/{table_id}/data"): _human(ProjectAction.CONTENT_WRITE),
    ("PUT", "/api/v1/tables/{table_id}/data"): _human(ProjectAction.CONTENT_WRITE),
    ("DELETE", "/api/v1/tables/{table_id}/data"): _human(ProjectAction.CONTENT_WRITE),

    # Tools derive Project from path/tool id.
    ("GET", "/api/v1/tools/"): _human(ProjectAction.AGENT_READ),
    ("POST", "/api/v1/tools/"): _human(ProjectAction.AGENT_MANAGE),
    ("GET", "/api/v1/tools/by-path/{path:path}"): _human(ProjectAction.CONTENT_READ),
    ("GET", "/api/v1/tools/{tool_id}"): _human(ProjectAction.AGENT_READ),
    ("PUT", "/api/v1/tools/{tool_id}"): _human(ProjectAction.AGENT_MANAGE),
    ("DELETE", "/api/v1/tools/{tool_id}"): _human(ProjectAction.AGENT_MANAGE),

    # Agent configuration & MCP surfaces (Cloud Pi Run routes retired in Step 15e).
    ("GET", "/api/v1/agent-config/"): _human(ProjectAction.AGENT_READ),
    ("GET", "/api/v1/agent-config/default"): _human(ProjectAction.AGENT_READ),
    ("GET", "/api/v1/agent-config/{agent_id}"): _human(ProjectAction.AGENT_READ),
    ("POST", "/api/v1/agent-config/"): _human(ProjectAction.AGENT_MANAGE),
    ("PUT", "/api/v1/agent-config/{agent_id}"): _human(ProjectAction.AGENT_MANAGE),
    ("DELETE", "/api/v1/agent-config/{agent_id}"): _human(ProjectAction.AGENT_MANAGE),
    ("POST", "/api/v1/agent-config/{agent_id}/bash"): _human(ProjectAction.AGENT_MANAGE),
    ("PUT", "/api/v1/agent-config/{agent_id}/bash"): _human(ProjectAction.AGENT_MANAGE),
    ("PUT", "/api/v1/agent-config/{agent_id}/bash/{bash_id}"): _human(ProjectAction.AGENT_MANAGE),
    ("DELETE", "/api/v1/agent-config/{agent_id}/bash/{bash_id}"): _human(ProjectAction.AGENT_MANAGE),
    ("GET", "/api/v1/agent-config/{agent_id}/executions"): _human(ProjectAction.AGENT_READ),
    ("GET", "/api/v1/mcp/agents/{agent_id}/status"): _human(ProjectAction.AGENT_READ),
    ("POST", "/api/v1/mcp/agents/{agent_id}/regenerate-key"): _human(ProjectAction.CREDENTIAL_MANAGE),
    ("GET", "/api/v1/mcp/agents/{agent_id}/tools"): _human(ProjectAction.AGENT_READ),
    ("POST", "/api/v1/mcp/agents/{agent_id}/tools"): _human(ProjectAction.AGENT_MANAGE),
    ("PUT", "/api/v1/mcp/agents/{agent_id}/tools/{tool_id}"): _human(ProjectAction.AGENT_MANAGE),
    ("DELETE", "/api/v1/mcp/agents/{agent_id}/tools/{tool_id}"): _human(ProjectAction.AGENT_MANAGE),

    ("POST", "/api/v1/projects/{project_id}/repository-context"): _human(ProjectAction.PROJECT_READ),
    ("DELETE", "/api/v1/projects/{project_id}/git-credentials/{credential_id}"): _owner("git_credential.owner"),

    # Delegated internal human calls.
    ("GET", "/internal/table/{table_id}"): _human(ProjectAction.CONTENT_READ),
    ("GET", "/internal/tables/{table_id}/context-schema"): _human(ProjectAction.CONTENT_READ),
    ("GET", "/internal/tables/{table_id}/context-data"): _human(ProjectAction.CONTENT_READ),
    ("POST", "/internal/tables/{table_id}/context-data"): _human(ProjectAction.CONTENT_WRITE),
    ("PUT", "/internal/tables/{table_id}/context-data"): _human(ProjectAction.CONTENT_WRITE),
    ("DELETE", "/internal/tables/{table_id}/context-data"): _human(ProjectAction.CONTENT_WRITE),
    ("GET", "/api/v1/nodes/project-audit-logs"): _human(ProjectAction.HISTORY_READ),
    ("GET", "/api/v1/nodes/{path:path}/audit-logs"): _human(ProjectAction.HISTORY_READ),
})

PROJECT_ROUTE_AUTHORIZATION.update({
    # Scope policy, Sandbox sessions and activity.
    ("GET", "/api/v1/activity/items"): _human(ProjectAction.HISTORY_READ),
})

PROJECT_ROUTE_AUTHORIZATION.update({
    # Upload/import tasks re-resolve ProjectGrant or user-bound upload ownership.
    ("POST", "/api/v1/ingest/submit/file"): _human(ProjectAction.INGEST_WRITE),
    ("POST", "/api/v1/ingest/upload/init"): _human(ProjectAction.INGEST_WRITE),
    ("PUT", "/api/v1/ingest/upload/part"): _human(ProjectAction.INGEST_WRITE),
    ("POST", "/api/v1/ingest/upload/complete"): _human(ProjectAction.INGEST_WRITE),
    ("POST", "/api/v1/ingest/upload/complete-batch"): _human(ProjectAction.INGEST_WRITE),
    ("POST", "/api/v1/ingest/upload/abort"): _owner("upload.owner"),
    ("POST", "/api/v1/ingest/submit/saas"): _human(ProjectAction.INGEST_WRITE),
    ("GET", "/api/v1/ingest/tasks/{task_id}"): _human(ProjectAction.CONTENT_READ),
    ("POST", "/api/v1/ingest/tasks/batch"): _human(ProjectAction.CONTENT_READ),
    ("DELETE", "/api/v1/ingest/tasks/{task_id}"): _human(ProjectAction.INGEST_WRITE),
    ("POST", "/api/v1/upload/submit/file"): _human(ProjectAction.INGEST_WRITE),
    ("POST", "/api/v1/upload/init"): _human(ProjectAction.INGEST_WRITE),
    ("PUT", "/api/v1/upload/part"): _human(ProjectAction.INGEST_WRITE),
    ("POST", "/api/v1/upload/complete"): _human(ProjectAction.INGEST_WRITE),
    ("POST", "/api/v1/upload/complete-batch"): _human(ProjectAction.INGEST_WRITE),
    ("POST", "/api/v1/upload/abort"): _owner("upload.owner"),
    ("POST", "/api/v1/imports"): _human(ProjectAction.INGEST_WRITE),
    ("GET", "/api/v1/imports"): _human(ProjectAction.CONTENT_READ),
    ("GET", "/api/v1/imports/{job_id}"): _human(ProjectAction.CONTENT_READ),
    ("DELETE", "/api/v1/imports/{job_id}"): _human(ProjectAction.INGEST_WRITE),

})

PROJECT_ROUTE_AUTHORIZATION.update({
    # MCP, Sandbox and unified Access administration.
    ("GET", "/api/v1/mcp-endpoints"): _human(ProjectAction.ACCESS_READ),
    ("GET", "/api/v1/mcp-endpoints/{endpoint_id}"): _human(ProjectAction.ACCESS_READ),
    ("GET", "/api/v1/mcp-endpoints/by-path/{path:path}"): _human(ProjectAction.ACCESS_READ),
    ("POST", "/api/v1/mcp-endpoints"): _human(ProjectAction.MCP_MANAGE),
    ("PUT", "/api/v1/mcp-endpoints/{endpoint_id}"): _human(ProjectAction.MCP_MANAGE),
    ("DELETE", "/api/v1/mcp-endpoints/{endpoint_id}"): _human(ProjectAction.MCP_MANAGE),
    ("POST", "/api/v1/mcp-endpoints/{endpoint_id}/regenerate-key"): _human(ProjectAction.CREDENTIAL_MANAGE),
    # Canonical Access resource boundary; global create also checks its kind-specific action.
    ("GET", "/api/v1/access/surfaces"): _human(ProjectAction.ACCESS_READ),
    ("POST", "/api/v1/access/surfaces"): _human(ProjectAction.ACCESS_MANAGE),
    ("GET", "/api/v1/access/surfaces/{access_surface_id}"): _human(ProjectAction.ACCESS_READ),
    ("PATCH", "/api/v1/access/surfaces/{access_surface_id}"): _human(ProjectAction.ACCESS_MANAGE),
    ("DELETE", "/api/v1/access/surfaces/{access_surface_id}"): _human(ProjectAction.ACCESS_MANAGE),
    ("PATCH", "/api/v1/access/surfaces/{access_surface_id}/rename"): _human(ProjectAction.ACCESS_MANAGE),
    ("POST", "/api/v1/access/surfaces/{access_surface_id}/regenerate-key"): _human(ProjectAction.CREDENTIAL_MANAGE),
    ("GET", "/api/v1/projects/{project_id}/access/surfaces"): _human(ProjectAction.ACCESS_READ),
    ("POST", "/api/v1/projects/{project_id}/access/surfaces"): _human(ProjectAction.ACCESS_MANAGE),
    ("POST", "/api/v1/projects/{project_id}/access/surfaces/enable-target"): _human(ProjectAction.ACCESS_MANAGE),
    ("PATCH", "/api/v1/projects/{project_id}/access/surfaces/{access_surface_id}"): _human(ProjectAction.ACCESS_MANAGE),
    ("DELETE", "/api/v1/projects/{project_id}/access/surfaces/{access_surface_id}"): _human(ProjectAction.ACCESS_MANAGE),
    ("POST", "/api/v1/projects/{project_id}/access/surfaces/{access_surface_id}/activate-agent"): _human(ProjectAction.AGENT_MANAGE),
    ("POST", "/api/v1/projects/{project_id}/access/surfaces/{access_surface_id}/pause"): _human(ProjectAction.ACCESS_MANAGE),
    ("POST", "/api/v1/projects/{project_id}/access/surfaces/{access_surface_id}/resume"): _human(ProjectAction.ACCESS_MANAGE),

})

for _method in ("GET", "POST", "PUT", "PATCH", "DELETE"):
    PROJECT_ROUTE_AUTHORIZATION[(_method, "/api/v1/mcp/proxy")] = _runtime(
        "mcp.invoke"
    )
    PROJECT_ROUTE_AUTHORIZATION[(_method, "/api/v1/mcp/proxy/{path:path}")] = _runtime(
        "mcp.invoke"
    )

PROJECT_ROUTE_AUTHORIZATION.update({
    ("POST", "/api/v1/imports/database/sources"): _human(ProjectAction.IMPORT_SOURCE_MANAGE),
    ("GET", "/api/v1/imports/database/sources"): _human(ProjectAction.ACCESS_READ),
    ("GET", "/api/v1/imports/database/sources/{import_database_source_id}"): _human(ProjectAction.ACCESS_READ),
    ("DELETE", "/api/v1/imports/database/sources/{import_database_source_id}"): _human(ProjectAction.IMPORT_SOURCE_MANAGE),
    ("GET", "/api/v1/imports/database/sources/{import_database_source_id}/tables"): _human(ProjectAction.ACCESS_READ),
    ("GET", "/api/v1/imports/database/sources/{import_database_source_id}/tables/{table_name}/preview"): _human(ProjectAction.ACCESS_READ),
    ("POST", "/api/v1/imports/database/sources/{import_database_source_id}/save"): _human(ProjectAction.CONTENT_WRITE),
})

# Incoming SSH credentials are issued on the Human management plane.
PROJECT_ROUTE_AUTHORIZATION.update({
    ("POST", "/api/v1/projects/{project_id}/workbench/ssh-grants"): _human(ProjectAction.CREDENTIAL_MANAGE),
    ("DELETE", "/api/v1/projects/{project_id}/workbench/ssh-grants/{grant_id}"): _human(ProjectAction.CREDENTIAL_MANAGE),
})

# Compatibility name for call sites that only consume Human action mappings.
PROJECT_ROUTE_ACTIONS = {
    key: contract.action
    for key, contract in PROJECT_ROUTE_AUTHORIZATION.items()
    if contract.plane is AuthorizationPlane.HUMAN_PROJECT
}


# Shared access lifecycle: verified human management and separate connector proof.
PROJECT_ROUTE_AUTHORIZATION.update({
    (method, "/api/v1/projects/{project_id}/access/" + suffix): _human(ProjectAction.CREDENTIAL_MANAGE)
    for method, suffix in (
        ("POST", "invitations"), ("GET", "{collection}"),
        ("POST", "requests/{request_id}/decision"),
        ("DELETE", "invitations/{invitation_id}"),
        ("PATCH", "grants/{grant_id}"), ("DELETE", "sessions/{session_id}"),
    )
})
PROJECT_ROUTE_AUTHORIZATION.update({
    (method, "/api/v1/access/" + suffix): _owner("access.registration_owner")
    for method, suffix in (
        ("POST", "registrations"), ("GET", "registrations"),
        ("GET", "registrations/{registration_id}/grants"),
        ("GET", "registrations/{registration_id}/requests"),
        ("PATCH", "registrations/{registration_id}"),
        ("PUT", "registrations/{registration_id}/credential"), ("POST", "requests"),
    )
})
PROJECT_ROUTE_AUTHORIZATION[("POST", "/api/v1/access/credentials/renew")] = _runtime("access.registration_renewal")
PROJECT_ROUTE_AUTHORIZATION.update({
    (method, "/api/v1/projects/{project_id}/agent-links"): _human(ProjectAction.CREDENTIAL_MANAGE)
    for method in ("POST", "GET", "DELETE")
})
PROJECT_ROUTE_AUTHORIZATION.update({
    ("GET", "/api/v1/agent-links/connections/{connection_id}/review"): _owner("access.agent_connection_owner"),
    ("POST", "/api/v1/agent-links/connections/{connection_id}/decision"): _owner("access.agent_connection_owner"),
    ("GET", "/agent/{invitation}"): _runtime("access.agent_link"),
    ("POST", "/api/v1/agent-links/connect"): _runtime("access.agent_link"),
    ("GET", "/api/v1/agent-links/connections/{connection_id}"): _runtime("access.agent_link"),
    ("POST", "/api/v1/agent-links/connections/{connection_id}/exec"): _runtime("access.agent_link"),
})
# Chat apps (09-chat-apps.md › Route manifest). Platform callbacks prove their
# origin with signatures and are not Project-scoped routes.
PROJECT_ROUTE_AUTHORIZATION.update({
    ("GET", "/api/v1/projects/{project_id}/chat-apps"): _human(ProjectAction.AGENT_READ),
    ("GET", "/api/v1/projects/{project_id}/chat-apps/sessions"): _human(ProjectAction.AGENT_READ),
    ("PATCH", "/api/v1/projects/{project_id}/chat-apps/sessions/{session_id}/sync"):
        _human(ProjectAction.AGENT_MANAGE),
    ("POST", "/api/v1/projects/{project_id}/chat-apps/links"): _human(ProjectAction.AGENT_MANAGE),
    ("GET", "/api/v1/projects/{project_id}/chat-apps/links/{link_id}"): _human(ProjectAction.AGENT_MANAGE),
    ("POST", "/api/v1/projects/{project_id}/chat-apps/connections"): _human(ProjectAction.AGENT_MANAGE),
    ("GET", "/api/v1/projects/{project_id}/chat-apps/connections/{connection_id}/channels"):
        _human(ProjectAction.AGENT_MANAGE),
    ("POST", "/api/v1/projects/{project_id}/chat-apps/conversations"): _human(ProjectAction.AGENT_MANAGE),
    ("POST", "/api/v1/projects/{project_id}/chat-apps/conversations/{conversation_id}/decision"):
        _human(ProjectAction.AGENT_MANAGE),
    ("PATCH", "/api/v1/projects/{project_id}/chat-apps/conversations/{conversation_id}"):
        _human(ProjectAction.AGENT_MANAGE),
    ("POST", "/api/v1/projects/{project_id}/chat-apps/conversations/{conversation_id}/owner"):
        _human(ProjectAction.AGENT_MANAGE),
    ("DELETE", "/api/v1/projects/{project_id}/chat-apps/conversations/{conversation_id}"):
        _human(ProjectAction.AGENT_MANAGE),
})
