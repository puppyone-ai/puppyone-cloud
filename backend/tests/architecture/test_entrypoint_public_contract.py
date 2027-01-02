"""Immutable historical contracts plus explicit reviewed publication/retirement deltas."""

import hashlib
import json
from datetime import UTC
from pathlib import Path

import pytest


def normalize(value):
    if isinstance(value, dict):
        return {
            key: normalize(item)
            for key, item in value.items()
            if key not in {"description", "summary", "tags"}
        }
    if isinstance(value, list):
        return [normalize(item) for item in value]
    return value


def fingerprint(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def contract(openapi):
    paths = normalize(openapi["paths"])
    # Existing FastAPI multi-method proxy routes choose their ID from a set.
    # Exclude ONLY those unstable IDs; their URLs, verbs and full schemas remain checked.
    for name in ("/api/v1/mcp/proxy", "/api/v1/mcp/proxy/{path}"):
        for operation in paths[name].values():
            operation.pop("operationId", None)
    return {
        "paths": {path: fingerprint(value) for path, value in paths.items()},
        "schemas": {
            name: fingerprint(value)
            for name, value in normalize(openapi["components"]["schemas"]).items()
        },
        "securitySchemes": normalize(openapi["components"].get("securitySchemes", {})),
    }


def test_exact_resource_retirement_preserves_every_unrelated_contract():
    from src.main import app

    expected = json.loads(
        (Path(__file__).with_name("entrypoint_contract_c28e38a3.json")).read_text()
    )
    # Keep the original and the four published S2 fixtures immutable. Removal
    # is exact and reviewed, never a wildcard exemption for unrelated APIs.
    for filename in (
        "synchronize_contract_delta.json",
        "access_contract_delta.json",
        "github_database_contract_delta.json",
        "aggregate_contract_delta.json",
        "host_mobile_push_contract_delta.json",
    ):
        delta = json.loads(Path(__file__).with_name(filename).read_text())
        for category in ("paths", "schemas"):
            assert not expected["contract"][category].keys() & delta[category].keys()
            expected["contract"][category].update(delta[category])
    retirement = json.loads(
        Path(__file__).with_name("retired_entrypoint_contract_delta.json").read_text()
    )
    for category in ("paths", "schemas"):
        delta = retirement[category]
        assert delta["changed"] == {}  # canonical and unrelated wires remain identical
        for name, digest in delta["removed"].items():
            assert expected["contract"][category].pop(name) == digest
        for name, digest in delta["added"].items():
            assert name not in expected["contract"][category]
            expected["contract"][category][name] = digest
    # ISSUE-062 adds ref/base metadata and byte-path alternatives only to these
    # content reads. Match exact before/after digests; do not rewrite any
    # historical publication/retirement fixture or exempt other APIs.
    native = json.loads(
        Path(__file__).with_name("native_content_read_contract_delta.json").read_text()
    )
    assert set(native["paths"]) == {
        f"/api/v1/content/{{project_id}}/{action}"
        for action in ("ls", "cat", "raw", "stat", "tree")
    }
    assert set(native["schemas"]) == {
        "ListDirResponse",
        "ReadFileResponse",
        "StatResponse",
        "TreeResponse",
        "VersionEntryResponse",
    }
    for category in ("paths", "schemas"):
        for name, change in native[category].items():
            assert expected["contract"][category][name] == change["before"]
            expected["contract"][category][name] = change["after"]
    # The optional bulk precondition follows the existing single-write contract.
    # Only this request schema changes; paths and historical fixtures do not.
    bulk = json.loads(Path(__file__).with_name("product_bulk_base_contract_delta.json").read_text())
    assert bulk["paths"] == {} and set(bulk["schemas"]) == {"BulkWriteRequest"}
    change = bulk["schemas"]["BulkWriteRequest"]
    assert expected["contract"]["schemas"]["BulkWriteRequest"] == change["before"]
    expected["contract"]["schemas"]["BulkWriteRequest"] = change["after"]
    product = json.loads(
        Path(__file__).with_name("native_product_write_contract_delta.json").read_text()
    )
    assert product["paths"] == {}
    assert set(product["schemas"]) == {
        "WriteFileRequest",
        "BulkWriteRequest",
        "MkdirRequest",
        "MoveRequest",
        "RemoveRequest",
    }
    assert set(product["added_schemas"]) == {"NativeProductWrite"}
    for name, change in product["schemas"].items():
        assert expected["contract"]["schemas"][name] == change["before"]
        expected["contract"]["schemas"][name] = change["after"]
    for name, digest in product["added_schemas"].items():
        assert name not in expected["contract"]["schemas"]
        expected["contract"]["schemas"][name] = digest
    status = json.loads(
        Path(__file__).with_name("native_operation_status_contract_delta.json").read_text()
    )
    assert set(status["paths"]) == {
        "/api/v1/content/{project_id}/operations/{request_key}",
        "/git/{project_id}.git/operations/{request_key}",
    }
    assert set(status["schemas"]) == {
        "NativeOperationStatusResponse",
        "NativeOperationStatusEnvelope",
    }
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & status[category].keys()
        expected["contract"][category].update(status[category])
    refs = json.loads(Path(__file__).with_name("native_ref_read_contract_delta.json").read_text())
    assert set(refs["changed_paths"]) == {
        f"/api/v1/content/{{project_id}}/{action}"
        for action in ("ls", "cat", "raw", "stat", "tree")
    }
    assert set(refs["paths"]) == {"/api/v1/content/{project_id}/refs", "/git/{project_id}.git/refs"}
    assert set(refs["schemas"]) == {
        "NativeRepositoryRefResponse",
        "NativeRepositoryMetadataResponse",
        "NativeRepositoryMetadataEnvelope",
    }
    for name, change in refs["changed_paths"].items():
        assert expected["contract"]["paths"][name] == change["before"]
        expected["contract"]["paths"][name] = change["after"]
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & refs[category].keys()
        expected["contract"][category].update(refs[category])
    bare = json.loads(
        Path(__file__).with_name("native_bare_management_contract_delta.json").read_text()
    )
    assert bare["paths"] == {}
    assert set(bare["changed_paths"]) == {"/api/v1/content/{project_id}/head"}
    assert set(bare["schemas"]) == {
        "NativeRepositoryCreate",
        "RepositoryHeadState",
        "RepositoryHeadUpdate",
    }
    assert set(bare["changed_schemas"]) == {"ProjectCreate"}
    for name, change in bare["changed_paths"].items():
        assert expected["contract"]["paths"][name] == change["before"]
        expected["contract"]["paths"][name] = change["after"]
    for name, change in bare["changed_schemas"].items():
        assert expected["contract"]["schemas"][name] == change["before"]
        expected["contract"]["schemas"][name] = change["after"]
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & bare[category].keys()
        expected["contract"][category].update(bare[category])
    # The independently merged Cloud Agent runtime replaces the old request-
    # owned POST /agents with its reviewed durable-run protocol. Keep this
    # explicit delta separate from native Git and every historical fixture.
    agent = json.loads(
        Path(__file__).with_name("cloud_agent_runtime_contract_delta.json").read_text()
    )
    assert set(agent["paths"]["removed"]) == {"/api/v1/agents"}
    assert set(agent["paths"]["added"]) == {
        "/api/v1/agents/runs",
        "/api/v1/agents/runs/{run_id}",
        "/api/v1/agents/requests/{project_id}/{request_id}",
        "/api/v1/agents/sessions/{session_id}/runs",
        "/api/v1/agents/runs/{run_id}/stop",
        "/api/v1/agents/runs/{run_id}/events",
        "/api/v1/agents/runs/{run_id}/approvals/{call_id}",
    }
    assert set(agent["schemas"]["removed"]) == {"AgentRequest", "ChatHistoryItem"}
    assert set(agent["schemas"]["added"]) == {"SubmitRun", "Approval"}
    for category in ("paths", "schemas"):
        assert agent[category]["changed"] == {}
        for name, digest in agent[category]["removed"].items():
            assert expected["contract"][category].pop(name) == digest
        for name, digest in agent[category]["added"].items():
            assert name not in expected["contract"][category]
            expected["contract"][category][name] = digest
    # Native-only cutover: exact retirement and SHA-256 history widening.
    engine = json.loads(
        Path(__file__).with_name("native_engine_retirement_contract_delta.json").read_text()
    )
    assert set(engine["paths"]["removed"]) == {
        "/api/v1/local-snapshots",
        "/api/v1/scope-sync/policy",
        "/api/v1/content/{project_id}/conflicts/pending",
        "/api/v1/scope-sync/ap/events",
        "/api/v1/scope-sync/activity",
        "/api/v1/content/{project_id}/conflicts/{pending_conflict_id}",
        "/api/v1/local-snapshots/{snapshot_id}/promote",
        "/api/v1/scope-sync/events",
        "/api/v1/local-snapshots/{snapshot_id}",
        "/api/v1/scope-sync/stats",
        "/api/v1/scope-sync/settings",
        "/api/v1/local-snapshots/{snapshot_id}/blobs",
        "/api/v1/content/{project_id}/conflicts/{pending_conflict_id}/resolve",
    }
    assert set(engine["paths"]["changed"]) == {
        "/api/v1/ap-fs/admin/fs-index/rebuild",
        "/api/v1/ap-fs/admin/object-integrity",
        "/api/v1/ap-fs/admin/text-index/rebuild",
    }
    assert engine["paths"]["added"] == {}
    assert set(engine["schemas"]["removed"]) == {
        "ShadowSnapshotResponse",
        "ApiResponse_UpsertShadowSnapshotResponse_",
        "ApiResponse__PromoteResponse_",
        "SyncSettingsBody",
        "ApiResponse_list_ShadowSnapshotResponse__",
        "ResolveConflictRequest",
        "UpsertShadowSnapshotRequest",
        "ShadowSnapshotEntry",
        "_ObjectIntegrityRequest",
        "_PromoteRequest",
        "_PromoteResponse",
        "PendingConflictDetail",
        "ApiResponse_list_PendingConflictSummary__",
        "PendingConflictSummary",
        "ResolveConflictResponse",
        "_BlobUploadRequest",
        "ApiResponse_ResolveConflictResponse_",
        "ApiResponse_PendingConflictDetail_",
        "UpsertShadowSnapshotResponse",
        "_BlobUploadResponse",
        "ApiResponse__BlobUploadResponse_",
        "_BlobUploadEntry",
    }
    assert set(engine["schemas"]["changed"]) == {
        "FileVersionInfo",
        "VersionHistoryResponse",
        "VersionHistoryRef",
    }
    assert engine["schemas"]["added"] == {}
    for category in ("paths", "schemas"):
        for name, digest in engine[category]["removed"].items():
            assert expected["contract"][category].pop(name) == digest
        for name, change in engine[category]["changed"].items():
            assert expected["contract"][category][name] == change["before"]
            expected["contract"][category][name] = change["after"]
    # Agent history is a bounded read operation. Preserve every historical
    # fixture and register only this new route; no other wire may drift.
    history = json.loads(
        Path(__file__).with_name("cloud_agent_history_contract_delta.json").read_text()
    )
    assert set(history["paths"]) == {"/api/v1/agents/sessions"}
    assert history["schemas"] == {}
    assert not expected["contract"]["paths"].keys() & history["paths"].keys()
    expected["contract"]["paths"].update(history["paths"])
    resource = json.loads(Path(__file__).with_name("workspace_resource_contract_delta.json").read_text())
    assert set(resource["paths"]) == {"/api/v1/content/{project_id}/resource"}
    assert set(resource["schemas"]) == {"ResourceResponse", "ApiResponse_ResourceResponse_"}
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & resource[category].keys()
        expected["contract"][category].update(resource[category])
    # Native Supabase sessions retire exactly the custom Redis login broker.
    auth = json.loads(Path(__file__).with_name("native_auth_retirement_contract_delta.json").read_text())
    assert set(auth["paths"]["removed"]) == {
        "/api/v1/auth/check-email",
        *(f"/api/v1/auth/desktop/{action}" for action in ("start", "bind", "complete", "exchange", "callback")),
    }
    assert set(auth["schemas"]["removed"]) == {
        "ApiResponse_CheckEmailResponse_", "CheckEmailRequest", "CheckEmailResponse",
        "ApiResponse_DesktopCompleteResponse_", "ApiResponse_DesktopStartResponse_",
        "DesktopBindRequest", "DesktopCompleteRequest", "DesktopCompleteResponse",
        "DesktopExchangeRequest", "DesktopStartRequest", "DesktopStartResponse",
    }
    for category in ("paths", "schemas"):
        assert auth[category]["added"] == auth[category]["changed"] == {}
        for name, digest in auth[category]["removed"].items():
            assert expected["contract"][category].pop(name) == digest
    email = json.loads(Path(__file__).with_name("email_first_auth_contract_delta.json").read_text())
    assert set(email["paths"]) == {"/api/v1/auth/check-email"}
    assert set(email["schemas"]) == {"CheckEmailRequest", "CheckEmailResponse", "ApiResponse_CheckEmailResponse_"}
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & email[category].keys()
        expected["contract"][category].update(email[category])
    parity = json.loads(Path(__file__).with_name("workspace_viewer_parity_contract_delta.json").read_text())
    assert set(parity["paths"]) == {
        "/api/v1/content/{project_id}/resource", "/api/v1/content/{project_id}/inline",
    }
    assert set(parity["schemas"]) == {"InlineSignRequest"}
    for category in ("paths", "schemas"):
        for name, change in parity[category].items():
            assert expected["contract"][category][name] == change["before"]
            expected["contract"][category][name] = change["after"]
    workbench = json.loads(
        Path(__file__).with_name("workbench_selection_contract_delta.json").read_text()
    )
    assert workbench["paths"] == {}
    assert set(workbench["schemas"]) == {"SubmitRun"}
    for name, change in workbench["schemas"].items():
        assert expected["contract"]["schemas"][name] == change["before"]
        expected["contract"]["schemas"][name] = change["after"]
    workbench = json.loads(Path(__file__).with_name("live_workbench_contract_delta.json").read_text())
    assert set(workbench["paths"]) == {
        "/api/v1/projects/{project_id}/workbench",
        "/api/v1/projects/{project_id}/workbench/files",
        "/api/v1/projects/{project_id}/workbench/file",
        "/api/v1/projects/{project_id}/workbench/events",
    }
    assert set(workbench["schemas"]) == {"FileOperation", "DirectoryOperation"}
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & workbench[category].keys()
        expected["contract"][category].update(workbench[category])
    ssh = json.loads(Path(__file__).with_name("hosted_ssh_contract_delta.json").read_text())
    assert set(ssh["paths"]) == {
        "/api/v1/projects/{project_id}/workbench/ssh-grants",
        "/api/v1/projects/{project_id}/workbench/ssh-grants/{grant_id}",
    }
    assert set(ssh["schemas"]) == {"SshGrantRequest"}
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & ssh[category].keys()
        expected["contract"][category].update(ssh[category])
    waiting = json.loads(
        Path(__file__).with_name("workspace_open_wait_contract_delta.json").read_text()
    )
    assert set(waiting["paths"]) == {"/api/v1/projects/{project_id}/workbench"}
    assert waiting["schemas"] == {}
    for name, change in waiting["paths"].items():
        assert expected["contract"]["paths"][name] == change["before"]
        expected["contract"]["paths"][name] = change["after"]
    # The shared History API was already merged at bc8714ec. Preserve the
    # historical fixtures and record only its exact reviewed wire delta.
    history = json.loads(Path(__file__).with_name("shared_history_contract_delta.json").read_text())
    assert set(history["paths"]) == {
        "/api/v1/content/{project_id}/commits", "/api/v1/content/{project_id}/commit-detail",
    }
    assert set(history["schemas"]) == {"FileVersionInfo", "ApiResponse_FileVersionInfo_"}
    for category, changes in history.items():
        for name, change in changes.items():
            assert expected["contract"][category].get(name) == change["before"]
            expected["contract"][category][name] = change["after"]
    internal_nodes = json.loads(
        Path(__file__).with_name("internal_nodes_retirement_contract_delta.json").read_text()
    )
    assert set(internal_nodes["paths"]["removed"]) == {
        f"/internal/nodes/{action}"
        for action in ("resolve-path", "list", "read", "write", "create", "rm", "rename", "move")
    }
    assert internal_nodes["schemas"] == {"removed": {}, "added": {}, "changed": {}}
    assert internal_nodes["paths"]["added"] == internal_nodes["paths"]["changed"] == {}
    for name, digest in internal_nodes["paths"]["removed"].items():
        assert expected["contract"]["paths"].pop(name) == digest
    # The host-local Agent workspace had no callers and is retired exactly;
    # Hosted Workspaces under /projects/{project_id}/workbench are unchanged.
    local_workspace = json.loads(
        Path(__file__).with_name("local_workspace_retirement_contract_delta.json").read_text()
    )
    assert set(local_workspace["paths"]["removed"]) == {
        "/api/v1/workspace/create",
        "/api/v1/workspace/{agent_id}/complete",
        "/api/v1/workspace/{agent_id}/status",
    }
    assert set(local_workspace["schemas"]["removed"]) == {
        "CreateWorkspaceRequest", "CreateWorkspaceResponse", "CompleteWorkspaceResponse",
        "WorkspaceStatusResponse", "ApiResponse_CreateWorkspaceResponse_",
        "ApiResponse_CompleteWorkspaceResponse_", "ApiResponse_WorkspaceStatusResponse_",
    }
    for category in ("paths", "schemas"):
        assert local_workspace[category]["added"] == local_workspace[category]["changed"] == {}
        for name, digest in local_workspace[category]["removed"].items():
            assert expected["contract"][category].pop(name) == digest
    # Scope Sandbox SSH is retired exactly; Hosted Workspace SSH grants under
    # /projects/{project_id}/workbench/ssh-grants are unchanged.
    scope_sandbox = json.loads(
        Path(__file__).with_name("scope_sandbox_retirement_contract_delta.json").read_text()
    )
    assert set(scope_sandbox["paths"]["removed"]) == {
        f"/api/v1/scope-sandboxes/{action}" for action in ("connect", "providers", "status", "revoke")
    }
    assert set(scope_sandbox["schemas"]["removed"]) == {"ConnectRequest", "RevokeRequest"}
    for category in ("paths", "schemas"):
        assert scope_sandbox[category]["added"] == scope_sandbox[category]["changed"] == {}
        for name, digest in scope_sandbox[category]["removed"].items():
            assert expected["contract"][category].pop(name) == digest
    lifecycle = json.loads(Path(__file__).with_name("access_lifecycle_contract_delta.json").read_text())
    assert set(lifecycle["paths"]) == {
        "/api/v1/access/registrations",
        "/api/v1/access/registrations/{registration_id}",
        "/api/v1/access/registrations/{registration_id}/credential",
        "/api/v1/access/registrations/{registration_id}/grants",
        "/api/v1/access/registrations/{registration_id}/requests",
        "/api/v1/access/requests", "/api/v1/access/credentials/renew",
        "/api/v1/projects/{project_id}/access/invitations",
        "/api/v1/projects/{project_id}/access/{collection}",
        "/api/v1/projects/{project_id}/access/requests/{request_id}/decision",
        "/api/v1/projects/{project_id}/access/invitations/{invitation_id}",
        "/api/v1/projects/{project_id}/access/grants/{grant_id}",
        "/api/v1/projects/{project_id}/access/sessions/{session_id}",
    }
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & lifecycle[category].keys()
        expected["contract"][category].update(lifecycle[category])
    agent_links = json.loads(Path(__file__).with_name("agent_links_contract_delta.json").read_text())
    assert set(agent_links["paths"]) == {
        "/api/v1/projects/{project_id}/agent-links",
        "/api/v1/agent-links/connect",
        "/api/v1/agent-links/connections/{connection_id}",
        "/api/v1/agent-links/connections/{connection_id}/review",
        "/api/v1/agent-links/connections/{connection_id}/decision",
    }
    assert set(agent_links["schemas"]) == {"AgentConnect", "AgentConnectionDecision", "AgentLinkCreate"}
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & agent_links[category].keys()
        expected["contract"][category].update(agent_links[category])
    # An Agent may name the picture shown beside it when it connects: one optional
    # request field. Paths, responses and every other schema stay identical.
    avatar = json.loads(Path(__file__).with_name("agent_avatar_contract_delta.json").read_text())
    assert avatar["paths"] == {} and set(avatar["schemas"]) == {"AgentConnect"}
    change = avatar["schemas"]["AgentConnect"]
    assert expected["contract"]["schemas"]["AgentConnect"] == change["before"]
    expected["contract"]["schemas"]["AgentConnect"] = change["after"]
    # Search Tools and the vector (Turbopuffer) backend are retired exactly. Tool
    # type enums lose "search" (ToolOut keeps reading existing rows) and the
    # dashboard drops index fields; every other wire stays identical.
    search = json.loads(
        Path(__file__).with_name("search_tool_retirement_contract_delta.json").read_text()
    )
    assert set(search["paths"]["removed"]) == {
        "/api/v1/tools/search",
        "/api/v1/tools/{tool_id}/search-index",
        "/internal/tools/{tool_id}/search",
        "/internal/turbopuffer/config",
        "/internal/turbopuffer/namespaces",
        *(
            f"/internal/turbopuffer/namespaces/{{namespace}}{suffix}"
            for suffix in (
                "", "/delete_all", "/metadata", "/multi_query", "/query", "/recall",
                "/warm_cache", "/write",
            )
        ),
    }
    assert set(search["schemas"]["removed"]) == {
        "ApiResponse_SearchIndexTaskOut_", "ApiResponse_dict_str__Any__", "SearchChunk",
        "SearchIndexTaskOut", "SearchResultItem", "SearchToolQueryInput",
        "SearchToolQueryResponse",
    }
    assert set(search["schemas"]["changed"]) == {"DashboardTool", "ToolCreate", "ToolOut", "ToolUpdate"}
    assert search["paths"]["changed"] == search["paths"]["added"] == search["schemas"]["added"] == {}
    for category in ("paths", "schemas"):
        for name, digest in search[category]["removed"].items():
            assert expected["contract"][category].pop(name) == digest
        for name, change in search[category]["changed"].items():
            assert expected["contract"][category][name] == change["before"]
            expected["contract"][category][name] = change["after"]
    # External sources are not offered: agents reach a Project through MCP, CLI,
    # SSH and Git. The delta names every route and schema that left with them.
    synchronize = json.loads(
        Path(__file__).with_name("synchronize_retirement_contract_delta.json").read_text()
    )
    assert all("/synchronize" in name for name in synchronize["paths"]["removed"])
    assert not any(
        category[kind]
        for category in (synchronize["paths"], synchronize["schemas"])
        for kind in ("added", "changed")
    )
    for category in ("paths", "schemas"):
        for name, digest in synchronize[category]["removed"].items():
            assert expected["contract"][category].pop(name) == digest
    # Workspace Git operations outside a Run are purely additive: no existing
    # path or schema changes, so nothing here rewrites an earlier fixture.
    workspace_git = json.loads(
        Path(__file__).with_name("workspace_git_contract_delta.json").read_text()
    )
    assert set(workspace_git["paths"]) == {
        f"/api/v1/projects/{{project_id}}/workbench/{action}"
        for action in ("publish", "sync", "sync/abort", "sync/finish")
    }
    assert set(workspace_git["schemas"]) == {"WorkspaceGitRequest", "WorkspaceSyncRequest"}
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & workspace_git[category].keys()
        expected["contract"][category].update(workspace_git[category])
    # Sandbox endpoints stopped executing with the native engine and are not an
    # access method: agents use MCP, CLI, SSH and Git.
    sandbox = json.loads(
        Path(__file__).with_name("sandbox_endpoint_retirement_contract_delta.json").read_text()
    )
    assert all("/sandbox-endpoint" in name for name in sandbox["paths"]["removed"])
    assert not any(
        category[kind]
        for category in (sandbox["paths"], sandbox["schemas"])
        for kind in ("added", "changed")
    )
    for category in ("paths", "schemas"):
        for name, digest in sandbox[category]["removed"].items():
            assert expected["contract"][category].pop(name) == digest
    # Device inventory is additive and gated off until the transport is accepted.
    hosts = json.loads(Path(__file__).with_name("host_inventory_contract_delta.json").read_text())
    assert all(path.startswith(("/api/v1/hosts", "/api/v1/host-directory")) for path in hosts["paths"])
    # Folder content travels only inside SSH that ends on the device: no plaintext file routes for devices.
    assert set(hosts["schemas"]) == {"DeviceRegistration", "DeviceChallengeRequest", "FolderRegistration",
                                     "FileWrite", "HostFolderUpdate", "HostDirectoryOperation",
                                     "HostSshCertificateRequest"}
    assert not any(path.startswith("/api/v1/hosts/folders/") and not path.endswith("/tunnel") for path in hosts["paths"])
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & hosts[category].keys()
        expected["contract"][category].update(hosts[category])
    # Keep the original published inventory pinned before adding signed operations.
    schemas = expected["contract"]["schemas"]
    # Computer CLI adds mutually exclusive optional folder UUIDs. Desktop requests keep
    # the original public-key-only contract.
    cert = normalize(app.openapi()["components"]["schemas"]["HostSshCertificateRequest"])
    # Apps has its own opt-in certificate purpose. Removing it must yield
    # the exact released schema, including the existing machine grant.
    assert "apps" not in cert["required"]
    assert cert["properties"].pop("apps") == {
        "anyOf": [{"type": "string", "const": "v1"}, {"type": "null"}],
        "title": "Apps",
    }
    assert fingerprint(cert) == "f7ebbcbb37e3a8b90b98f7ca1293327d21b0965e298bdbba2431855ec32ddaca"
    # The device SSH tunnel accepts a separate, optional grant version. Removing
    # that field must reproduce the entire previous certificate request.
    assert "exec_grant" not in cert["required"]
    assert cert["properties"].pop("exec_grant") == {
        "anyOf": [{"type": "string", "format": "uuid"}, {"type": "null"}],
        "title": "Exec Grant",
    }
    assert fingerprint(cert) == "c7c97e750b98f13a078da6e4553b2439b20557b912856a00d2c5248dd29c0c3f"
    assert "read_folder_id" not in cert["required"]
    assert cert["properties"].pop("read_folder_id")["anyOf"] == [
        {"type": "string", "format": "uuid"}, {"type": "null"}
    ]
    assert fingerprint(cert) == "735cbb5359ca0d8b70100c50193e07f563c41a305969f4cf2bd1986996385058"
    assert "exec_folder_id" not in cert["required"]
    assert cert["properties"].pop("exec_folder_id")["anyOf"] == [
        {"type": "string", "format": "uuid"}, {"type": "null"}
    ]
    assert fingerprint(cert) == schemas["HostSshCertificateRequest"]
    schemas["HostSshCertificateRequest"] = "83f701d870ff6d5ac445f70785a3778cb3e76ae4b242a1ecf31514b79889a96d"
    assert schemas["FolderRegistration"] == "8613dd10c9ba5809e3678642d6aa2ca2144059197fa43332f6fc4780dff99317"
    schemas["FolderRegistration"] = "b06574c0ca813565aa02a4d04b4443097d1e69dd9f25c6708b3e79bfb7059a5c"
    assert schemas["DeviceRegistration"] == "269b5c3bf9fb882f6e29c3946b0c24194b3036b40c88e217a2e14d10cadfd41d"
    assert "MachineProof" not in schemas
    schemas["DeviceRegistration"] = "956728d99d6c153ec670400d28581b527ea9969fcef5751b2c938fa1f19d5ce4"
    schemas["MachineProof"] = "d40123a7a7d42668496231fbdabfb727e6fa7aa92d4d40d27e2033fe5330a898"
    # Explicit personal-space discovery expands OrganizationOut; keep every
    # unrelated historical path/schema immutable rather than re-recording all.
    spaces = json.loads(Path(__file__).with_name("personal_spaces_contract_delta.json").read_text())
    assert set(spaces["paths"]) == {"/api/v1/auth/personal-space"}
    assert set(spaces["schemas"]) == {"OrganizationOut"}
    assert not expected["contract"]["paths"].keys() & spaces["paths"].keys()
    expected["contract"]["paths"].update(spaces["paths"])
    for name, change in spaces["schemas"].items():
        assert expected["contract"]["schemas"][name] == change["before"]
        expected["contract"]["schemas"][name] = change["after"]
    unified = json.loads(Path(__file__).with_name("unified_spaces_contract_delta.json").read_text())
    expected["contract"]["paths"].update(unified["paths"])
    expected["contract"]["schemas"].update(unified["schemas"])
    classification = json.loads(Path(__file__).with_name("space_classification_contract_delta.json").read_text())
    assert classification["paths"] == {} and set(classification["schemas"]) == {"OrganizationOut"}
    for name, change in classification["schemas"].items():
        assert expected["contract"]["schemas"][name] == change["before"]
        expected["contract"]["schemas"][name] = change["after"]
    # The Cloud Computer adds its owner settings and the screen ticket; the
    # screen stream itself is a WebSocket and has no OpenAPI operation.
    computer = json.loads(Path(__file__).with_name("cloud_computer_contract_delta.json").read_text())
    assert set(computer["paths"]) == {
        "/api/v1/projects/{project_id}/workbench/sandbox",
        "/api/v1/projects/{project_id}/workbench/screen/session",
    }
    assert set(computer["schemas"]) == {"SandboxSettings"}
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & computer[category].keys()
        expected["contract"][category].update(computer[category])
    # Access analytics (never written, no client) and the session-only chat API
    # (no client; Cloud Agent runs own chat_sessions/chat_messages) retire exactly.
    retired = json.loads(
        Path(__file__).with_name("analytics_chat_retirement_contract_delta.json").read_text()
    )
    assert set(retired["paths"]["removed"]) == {
        "/api/v1/analytics/access-summary",
        "/api/v1/analytics/access-timeseries",
        "/api/v1/chat/sessions",
        "/api/v1/chat/sessions/{session_id}",
        "/api/v1/chat/sessions/{session_id}/messages",
    }
    assert set(retired["schemas"]["removed"]) == {
        "CreateSessionRequest", "UpdateSessionRequest", "TimeSeriesBucket", "TimeSeriesResponse",
    }
    for category in ("paths", "schemas"):
        assert retired[category]["added"] == retired[category]["changed"] == {}
        for name, digest in retired[category]["removed"].items():
            assert expected["contract"][category].pop(name) == digest
    # A linked Agent runs commands over HTTPS too: one new path, signed by its SSH
    # key in headers, with a plain-text body both ways, so no new schema.
    https = json.loads(
        Path(__file__).with_name("agent_https_commands_contract_delta.json").read_text()
    )
    assert set(https["paths"]) == {"/api/v1/agent-links/connections/{connection_id}/exec"}
    assert https["schemas"] == {}
    assert not expected["contract"]["paths"].keys() & https["paths"].keys()
    expected["contract"]["paths"].update(https["paths"])
    # Cloud Computer settings exposes the per-project Tier 2 isolated Agent
    # sandbox toggle (isolated_agent_sandboxes) on SandboxSettings only.
    isolated_sandboxes = json.loads(
        Path(__file__).with_name("isolated_agent_sandboxes_contract_delta.json").read_text()
    )
    assert isolated_sandboxes["paths"] == {} and set(isolated_sandboxes["schemas"]) == {
        "SandboxSettings"
    }
    for name, change in isolated_sandboxes["schemas"].items():
        assert expected["contract"]["schemas"][name] == change["before"]
        expected["contract"]["schemas"][name] = change["after"]
    # Cloud Computer live profile upgrade adds optional apply_now on SandboxSettings only.
    desktop_upgrade = json.loads(
        Path(__file__).with_name("desktop_live_upgrade_contract_delta.json").read_text()
    )
    assert desktop_upgrade["paths"] == {} and set(desktop_upgrade["schemas"]) == {
        "SandboxSettings"
    }
    for name, change in desktop_upgrade["schemas"].items():
        assert expected["contract"]["schemas"][name] == change["before"]
        expected["contract"]["schemas"][name] = change["after"]
    # Chat apps: Desktop project routes and signed platform callbacks are new;
    # no existing path or schema changes.
    chat_apps = json.loads(Path(__file__).with_name("chat_apps_contract_delta.json").read_text())
    assert set(chat_apps) == {"added"}
    assert all("chat-apps" in path for path in chat_apps["added"]["paths"])
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & chat_apps["added"][category].keys()
        expected["contract"][category].update(chat_apps["added"][category])
    # Shared project group chat adds only optional session_visibility to SubmitRun.
    shared_chat = json.loads(
        Path(__file__).with_name("shared_project_chat_contract_delta.json").read_text()
    )
    assert shared_chat["paths"] == {} and set(shared_chat["schemas"]) == {"SubmitRun"}
    for name, change in shared_chat["schemas"].items():
        assert expected["contract"]["schemas"][name] == change["before"]
        expected["contract"]["schemas"][name] = change["after"]
    # Shared task visibility toggling & ownership takeover add two new session
    # endpoints and one request schema without modifying existing contracts.
    task_controls = json.loads(
        Path(__file__).with_name("shared_task_visibility_takeover_contract_delta.json").read_text()
    )
    assert set(task_controls["paths"]) == {
        "/api/v1/agents/sessions/{session_id}/visibility",
        "/api/v1/agents/sessions/{session_id}/takeover",
    }
    assert set(task_controls["schemas"]) == {"UpdateSessionVisibility"}
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & task_controls[category].keys()
        expected["contract"][category].update(task_controls[category])
    # Cloud Agent multimodal image attachments add ImageAttachment and optional
    # SubmitRun.attachments without changing any paths or unrelated schemas.
    multimodal = json.loads(
        Path(__file__).with_name("cloud_agent_multimodal_attachments_contract_delta.json").read_text()
    )
    assert multimodal["paths"] == {}
    assert set(multimodal["added_schemas"]) == {"ImageAttachment"}
    assert set(multimodal["schemas"]) == {"SubmitRun"}
    for name, digest in multimodal["added_schemas"].items():
        assert name not in expected["contract"]["schemas"]
        expected["contract"]["schemas"][name] = digest
    for name, change in multimodal["schemas"].items():
        assert expected["contract"]["schemas"][name] == change["before"]
        expected["contract"]["schemas"][name] = change["after"]
    # Per-user Personal BYO Agent VM (Tier 2 fly_host_export) adds dedicated
    # /workbench/personal-agent/* endpoints and two request schemas without
    # altering any existing endpoint or schema.
    personal_agent = json.loads(
        Path(__file__).with_name("personal_agent_host_contract_delta.json").read_text()
    )
    assert all(
        path.startswith("/api/v1/projects/{project_id}/workbench/personal-agent")
        for path in personal_agent["paths"]
    )
    assert set(personal_agent["schemas"]) == {
        "PersonalAgentAuthCallbackRequest",
        "PersonalAgentRunRequest",
    }
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & personal_agent[category].keys()
        expected["contract"][category].update(personal_agent[category])
    # Optional `since_phase` query parameter on GET /workbench enables immediate
    # wake-up on `operation_phase` transitions without altering any other route.
    phase_stream = json.loads(
        Path(__file__).with_name("workspace_open_phase_stream_contract_delta.json").read_text()
    )
    assert set(phase_stream["paths"]) == {"/api/v1/projects/{project_id}/workbench"}
    assert phase_stream["schemas"] == {}
    for name, change in phase_stream["paths"].items():
        assert expected["contract"]["paths"][name] == change["before"]
        expected["contract"]["paths"][name] = change["after"]
    # Thin executor control plane adds a single-use exec ticket endpoint for
    # WebSocket NDJSON stdio bridging into the user's Personal Agent VM.
    personal_agent_exec = json.loads(
        Path(__file__).with_name("personal_agent_exec_contract_delta.json").read_text()
    )
    assert set(personal_agent_exec["paths"]) == {
        "/api/v1/projects/{project_id}/workbench/personal-agent/exec/ticket",
    }
    assert personal_agent_exec["schemas"] == {}
    assert not expected["contract"]["paths"].keys() & personal_agent_exec["paths"].keys()
    expected["contract"]["paths"].update(personal_agent_exec["paths"])
    # Personal BYO Agent OAuth lifecycle adds RFC 8628 device-code start method,
    # status polling, and explicit cloud-VM logout without altering unrelated routes.
    oauth_lifecycle = json.loads(
        Path(__file__)
        .with_name("personal_agent_oauth_lifecycle_contract_delta.json")
        .read_text()
    )
    assert set(oauth_lifecycle["added_paths"]) == {
        "/api/v1/projects/{project_id}/workbench/personal-agent/agents/{agent_id}/auth/status",
        "/api/v1/projects/{project_id}/workbench/personal-agent/agents/{agent_id}/auth/logout",
    }
    assert set(oauth_lifecycle["paths"]) == {
        "/api/v1/projects/{project_id}/workbench/personal-agent/agents/{agent_id}/auth/start",
    }
    assert set(oauth_lifecycle["added_schemas"]) == {"PersonalAgentAuthStartRequest"}
    assert not expected["contract"]["paths"].keys() & oauth_lifecycle["added_paths"].keys()
    expected["contract"]["paths"].update(oauth_lifecycle["added_paths"])
    for name, change in oauth_lifecycle["paths"].items():
        assert expected["contract"]["paths"][name] == change["before"]
        expected["contract"]["paths"][name] = change["after"]
    assert not expected["contract"]["schemas"].keys() & oauth_lifecycle["added_schemas"].keys()
    expected["contract"]["schemas"].update(oauth_lifecycle["added_schemas"])
    # Cloud Agent Compute split adds canonical `/agent-compute/*` routes while keeping
    # every legacy `/workbench/personal-agent/*` alias hash byte-for-byte identical.
    agent_compute = json.loads(
        Path(__file__).with_name("agent_compute_contract_delta.json").read_text()
    )
    assert all(
        path.startswith("/api/v1/projects/{project_id}/agent-compute")
        for path in agent_compute["paths"]
    )
    assert agent_compute["schemas"] == {}
    assert not expected["contract"]["paths"].keys() & agent_compute["paths"].keys()
    expected["contract"]["paths"].update(agent_compute["paths"])
    # Agent Compute offers exactly three CLIs (Claude Code, Codex, GitHub
    # Copilot): only the `{agent_id}` routes and the run request's agent enum
    # change; every other wire stays byte-for-byte identical.
    three_clis = json.loads(
        Path(__file__).with_name("agent_compute_three_clis_contract_delta.json").read_text()
    )
    assert all(path.endswith(("/agents/{agent_id}", "/install", "/auth/start",
                              "/auth/status", "/auth/logout", "/auth/callback"))
               for path in three_clis["paths"])
    assert set(three_clis["schemas"]) == {"PersonalAgentRunRequest"}
    for category in ("paths", "schemas"):
        for name, change in three_clis[category].items():
            assert expected["contract"][category][name] == change["before"]
            expected["contract"][category][name] = change["after"]
    # Cross-machine Agents: a computer reports its Agent conversations' states
    # (ids and state only) and its window lease; the owner's other computers
    # read them and follow them live. Additive only.
    host_statuses = json.loads(
        Path(__file__).with_name("host_session_statuses_contract_delta.json").read_text()
    )
    assert set(host_statuses["added_paths"]) == {
        "/api/v1/hosts/statuses",
        "/api/v1/hosts/statuses/stream",
        "/api/v1/hosts/devices/{device_id}/sessions/status",
        "/api/v1/hosts/devices/{device_id}/sessions/snapshot",
        "/api/v1/hosts/devices/{device_id}/window/heartbeat",
    }
    assert set(host_statuses["added_schemas"]) == {
        "SessionStatusReport",
        "SessionStatusSnapshotEntry",
        "SessionStatusSnapshotRequest",
        "WindowHeartbeatRequest",
    }
    assert not expected["contract"]["paths"].keys() & host_statuses["added_paths"].keys()
    expected["contract"]["paths"].update(host_statuses["added_paths"])
    assert not expected["contract"]["schemas"].keys() & host_statuses["added_schemas"].keys()
    expected["contract"]["schemas"].update(host_statuses["added_schemas"])
    # Cloud Machine appearance persistence, optional agent_id on GET /agents/sessions,
    # and user-scoped Personal BYO Agent session sync under /agent-compute/sessions.
    sync_delta = json.loads(
        Path(__file__)
        .with_name("cloud_machine_appearance_and_session_sync_contract_delta.json")
        .read_text()
    )
    assert set(sync_delta["added_paths"]) == {
        "/api/v1/projects/{project_id}/agent-compute/sessions",
        "/api/v1/projects/{project_id}/agent-compute/sessions/{session_id}",
    }
    assert set(sync_delta["paths"]) == {"/api/v1/agents/sessions"}
    assert set(sync_delta["added_schemas"]) == {
        "PersonalAgentSessionUpsert",
        "ProjectAppearance",
        "ProjectAppearanceBanner",
    }
    assert set(sync_delta["schemas"]) == {"ProjectCreate", "ProjectOut", "ProjectUpdate"}
    assert not expected["contract"]["paths"].keys() & sync_delta["added_paths"].keys()
    expected["contract"]["paths"].update(sync_delta["added_paths"])
    for name, change in sync_delta["paths"].items():
        assert expected["contract"]["paths"][name] == change["before"]
        expected["contract"]["paths"][name] = change["after"]
    assert not expected["contract"]["schemas"].keys() & sync_delta["added_schemas"].keys()
    expected["contract"]["schemas"].update(sync_delta["added_schemas"])
    for name, change in sync_delta["schemas"].items():
        assert expected["contract"]["schemas"][name] == change["before"]
        expected["contract"]["schemas"][name] = change["after"]
    # A cloud computer's chat records (ADR-026): its headless Host keeps them in
    # the Cloud under its own device, every request device-signed. Additive only.
    chat_records = json.loads(
        Path(__file__).with_name("host_chat_records_contract_delta.json").read_text()
    )
    base = "/api/v1/hosts/devices/{device_id}/chat-records"
    assert set(chat_records["added_paths"]) == {
        f"{base}/sessions",
        f"{base}/sessions/{{session_id}}",
        f"{base}/sessions/{{session_id}}/events",
        f"{base}/sessions/{{session_id}}/archive",
        f"{base}/sessions/{{session_id}}/delete",
        f"{base}/provider-sessions/{{provider_id}}/{{provider_session_id}}",
    }
    assert set(chat_records["added_schemas"]) == {
        "ChatRecordSession", "ChatRecordPatch", "ChatRecordEvent",
        "ChatRecordAppend", "ChatRecordArchive", "ChatRecordDelete",
    }
    assert not expected["contract"]["paths"].keys() & chat_records["added_paths"].keys()
    expected["contract"]["paths"].update(chat_records["added_paths"])
    assert not expected["contract"]["schemas"].keys() & chat_records["added_schemas"].keys()
    expected["contract"]["schemas"].update(chat_records["added_schemas"])
    # A PuppyOne Host spends its owner's managed AI credit with a 15-minute model
    # token: issued to the signed-in person (for their own computer's Host) or to a
    # cloud computer's device, accepted only by the Host's own completions route.
    model_token = json.loads(
        Path(__file__).with_name("host_model_tokens_contract_delta.json").read_text()
    )
    assert set(model_token["added_paths"]) == {
        "/api/v1/ai/model-tokens",
        "/api/v1/ai/host/chat/completions",
        "/api/v1/ai/host/balance",
        "/api/v1/hosts/devices/{device_id}/model-token",
    }
    assert not expected["contract"]["paths"].keys() & model_token["added_paths"].keys()
    expected["contract"]["paths"].update(model_token["added_paths"])
    # A new cloud computer's Host enrolls itself with the one-time code the Cloud
    # handed the machine: no person, no device key yet (ADR-025 decision A).
    enrollment = json.loads(
        Path(__file__).with_name("host_enrollment_contract_delta.json").read_text()
    )
    assert set(enrollment["added_paths"]) == {"/api/v1/hosts/devices/enroll"}
    assert not expected["contract"]["paths"].keys() & enrollment["added_paths"].keys()
    assert not expected["contract"]["schemas"].keys() & enrollment["added_schemas"].keys()
    expected["contract"]["paths"].update(enrollment["added_paths"])
    expected["contract"]["schemas"].update(enrollment["added_schemas"])
    # A cloud computer's Host publishes workspace changes to Git via a device-signed
    # route after user approval on Channel 1 (ADR-025 decision E, step 15c).
    device_publish = json.loads(
        Path(__file__).with_name("host_device_publish_contract_delta.json").read_text()
    )
    assert set(device_publish["added_paths"]) == {"/api/v1/hosts/devices/{device_id}/publish"}
    assert set(device_publish["added_schemas"]) == {"DevicePublishRequest"}
    assert not expected["contract"]["paths"].keys() & device_publish["added_paths"].keys()
    assert not expected["contract"]["schemas"].keys() & device_publish["added_schemas"].keys()
    expected["contract"]["paths"].update(device_publish["added_paths"])
    expected["contract"]["schemas"].update(device_publish["added_schemas"])
    # Cloud BYO CLIs now run through the computer's PuppyOne Host (ADR-025).
    # Retire the old control-plane agent/exec/run/session routes while keeping
    # status, open and catalog intact.
    byo_retired = json.loads(
        Path(__file__)
        .with_name("agent_compute_byo_retirement_contract_delta.json")
        .read_text()
    )
    byo_prefixes = (
        "/api/v1/projects/{project_id}/agent-compute/",
        "/api/v1/projects/{project_id}/workbench/personal-agent/",
    )
    assert set(byo_retired["paths"]["removed"]) == {
        *(
            f"{prefix}{suffix}"
            for prefix in byo_prefixes
            for suffix in (
                "agents",
                "agents/{agent_id}",
                "agents/{agent_id}/auth/callback",
                "agents/{agent_id}/auth/logout",
                "agents/{agent_id}/auth/start",
                "agents/{agent_id}/auth/status",
                "agents/{agent_id}/install",
                "exec/ticket",
                "runs",
                "runs/{run_id}/stop",
            )
        ),
        "/api/v1/projects/{project_id}/agent-compute/sessions",
        "/api/v1/projects/{project_id}/agent-compute/sessions/{session_id}",
    }
    assert set(byo_retired["schemas"]["removed"]) == {
        "PersonalAgentAuthCallbackRequest",
        "PersonalAgentAuthStartRequest",
        "PersonalAgentRunRequest",
        "PersonalAgentSessionUpsert",
    }
    for category in ("paths", "schemas"):
        assert byo_retired[category]["added"] == byo_retired[category]["changed"] == {}
        for name, digest in byo_retired[category]["removed"].items():
            assert expected["contract"][category].pop(name) == digest
    # Cloud Pi Run HTTP routes & schemas are retired (Step 15e): built-in
    # PuppyOne Agent runs now execute inside each cloud computer's PuppyOne Host.
    cloud_pi_retired = json.loads(
        Path(__file__)
        .with_name("cloud_pi_retirement_contract_delta.json")
        .read_text()
    )
    assert set(cloud_pi_retired["paths"]["removed"]) == {
        "/api/v1/agents/requests/{project_id}/{request_id}",
        "/api/v1/agents/runs",
        "/api/v1/agents/runs/{run_id}",
        "/api/v1/agents/runs/{run_id}/approvals/{call_id}",
        "/api/v1/agents/runs/{run_id}/events",
        "/api/v1/agents/runs/{run_id}/stop",
        "/api/v1/agents/sessions",
        "/api/v1/agents/sessions/{session_id}/runs",
        "/api/v1/agents/sessions/{session_id}/takeover",
        "/api/v1/agents/sessions/{session_id}/visibility",
    }
    assert set(cloud_pi_retired["schemas"]["removed"]) == {
        "Approval",
        "ImageAttachment",
        "SubmitRun",
        "UpdateSessionVisibility",
    }
    for category in ("paths", "schemas"):
        assert cloud_pi_retired[category]["added"] == cloud_pi_retired[category]["changed"] == {}
        for name, digest in cloud_pi_retired[category]["removed"].items():
            assert expected["contract"][category].pop(name) == digest
    # Step 17c: owner-only web HTTP/SSE proxy to the caller's cloud computer Host.
    web_host = json.loads(
        Path(__file__).with_name("web_cloud_host_proxy_contract_delta.json").read_text()
    )
    assert set(web_host["paths"]) == {
        "/api/v1/projects/{project_id}/host/capabilities",
        "/api/v1/projects/{project_id}/host/sessions",
        "/api/v1/projects/{project_id}/host/sessions/{session_id}/runs",
        "/api/v1/projects/{project_id}/host/turns",
        "/api/v1/projects/{project_id}/host/requests/{request_id}",
        "/api/v1/projects/{project_id}/host/runs/{run_id}",
        "/api/v1/projects/{project_id}/host/runs/{run_id}/events",
        "/api/v1/projects/{project_id}/host/runs/{run_id}/stop",
        "/api/v1/projects/{project_id}/host/runs/{run_id}/approvals/{call_id}",
        "/api/v1/projects/{project_id}/host/runs/{run_id}/questions/{question_id}",
    }
    assert set(web_host["schemas"]) == {
        "ImageAttachment",
        "WebHostApprovalRequest",
        "WebHostQuestionAnswer",
        "WebHostTurnSubmit",
    }
    for category in ("paths", "schemas"):
        assert not expected["contract"][category].keys() & web_host[category].keys()
        expected["contract"][category].update(web_host[category])
    # Step 17g: owner-only non-waking chat history read endpoints (device-level + project-level).
    chat_history = json.loads(
        Path(__file__).with_name("host_chat_history_contract_delta.json").read_text()
    )
    assert set(chat_history["added_paths"]) == {
        "/api/v1/hosts/devices/{device_id}/chat-history/sessions",
        "/api/v1/hosts/devices/{device_id}/chat-history/sessions/{session_id}/events",
        "/api/v1/projects/{project_id}/host/sessions/{session_id}/events",
    }
    assert set(chat_history["changed_paths"]) == {
        "/api/v1/projects/{project_id}/host/sessions",
    }
    assert not expected["contract"]["paths"].keys() & chat_history["added_paths"].keys()
    expected["contract"]["paths"].update(chat_history["added_paths"])
    for name, change in chat_history["changed_paths"].items():
        assert expected["contract"]["paths"][name] == change["before"]
        expected["contract"]["paths"][name] = change["after"]
    assert app.openapi()["components"]["schemas"]["OrganizationOut"]["properties"]["kind"] == {
        "const": "space", "default": "space", "title": "Kind", "type": "string",
    }
    # Signed device access is additive. Older clients can still send a registration
    # without an identity proof. Pin both sides of the one changed input type.
    device = json.loads(Path(__file__).with_name("host_device_identity_contract_delta.json").read_text())
    assert set(device["added_paths"]) == {"/api/v1/hosts/devices/{device_id}/access/{action}"}
    assert set(device["added_schemas"]) == {"DeviceIdentityProof"}
    assert set(device["changed_schemas"]) == {"DeviceRegistration"}
    for category in ("paths", "schemas"):
        additions = device["added_" + category]
        assert not additions.keys() & expected["contract"][category].keys()
        expected["contract"][category].update(additions)
    change = device["changed_schemas"]["DeviceRegistration"]
    assert expected["contract"]["schemas"]["DeviceRegistration"] == change["before"]
    expected["contract"]["schemas"]["DeviceRegistration"] = change["after"]
    assert "identity" not in app.openapi()["components"]["schemas"]["DeviceRegistration"]["required"]
    # Outbound registration is additive; it must not change the Host registration schema.
    pinned = json.loads(Path(__file__).with_name("host_client_access_contract_delta.json").read_text())
    clients = {key: {item["name"]: item["sha256"] for item in rows} for key, rows in pinned.items()}
    assert set(clients["paths"]) == {"/api/v1/hosts/clients", "/api/v1/hosts/clients/{client_id}"}
    assert set(clients["schemas"]) == {"ClientRegistration"}
    for category in ("paths", "schemas"):
        assert not clients[category].keys() & expected["contract"][category].keys()
        expected["contract"][category].update(clients[category])
    # Preserve the audited baseline. The existing Host/Slack routes added optional
    # selectors and Slack binding is members-only. Uploads add a chunk variant.
    computer = json.loads(Path(__file__).with_name("computer_host_contract_delta.json").read_text())
    assert set(computer["added_schemas"]) == {"CloudComputerIdentity", "FileUploadChunk"}
    assert set(computer["changed_schemas"]) == {"ProjectOut", "BindChannel"}
    assert set(computer["changed_paths"]) == {
        "/api/v1/projects/{project_id}/chat-apps/sessions",
        "/api/v1/projects/{project_id}/host/capabilities",
        "/api/v1/projects/{project_id}/host/sessions/{session_id}/runs",
        "/api/v1/projects/{project_id}/workbench/file",
    }
    for category in ("paths", "schemas"):
        for name, change in computer["changed_" + category].items():
            assert expected["contract"][category][name] == change["before"]
            expected["contract"][category][name] = change["after"]
    assert not computer["added_schemas"].keys() & expected["contract"]["schemas"].keys()
    expected["contract"]["schemas"].update(computer["added_schemas"])
    project = app.openapi()["components"]["schemas"]["ProjectOut"]["properties"]
    assert {"id", "org_id", "computer"} <= project.keys()
    assert project["computer"]["readOnly"] is True
    # A computer's operating system: offered, chosen and shown. One additive field each.
    platforms = json.loads(
        Path(__file__).with_name("computer_platform_contract_delta.json").read_text()
    )
    assert set(platforms["changed_schemas"]) == {
        "OrganizationOut",
        "SandboxSettings",
        "ProjectOut",
    }
    for name, change in platforms["changed_schemas"].items():
        assert expected["contract"]["schemas"][name] == change["before"]
        expected["contract"]["schemas"][name] = change["after"]
    # Transfers add guarded file removal and non-recursive directory removal.
    transfers = json.loads(
        Path(__file__).with_name("guarded_workspace_transfer_contract_delta.json").read_text()
    )
    assert set(transfers["changed_schemas"]) == {"DirectoryOperation"}
    change = transfers["changed_schemas"]["DirectoryOperation"]
    schemas = expected["contract"]["schemas"]
    assert schemas["DirectoryOperation"] == change["before"]
    schemas["DirectoryOperation"] = change["after"]
    operation = app.openapi()["components"]["schemas"]["DirectoryOperation"]
    assert set(operation["properties"]["action"]["enum"]) == {
        "mkdir", "move", "remove", "remove_if_revision", "remove_empty_dir"
    }
    assert "expected_revision" in operation["properties"]
    assert set(operation["required"]) == {"action", "path"}
    # File browsers opt out of the sandbox projection. Prove the original
    # contract is unchanged when removing only this optional query parameter.
    workbench = "/api/v1/projects/{project_id}/workbench"
    path = normalize(app.openapi()["paths"][workbench])
    parameters = path["get"]["parameters"]
    selector, = [param for param in parameters if param["name"] == "status_only"]
    assert selector["in"] == "query" and not selector["required"]
    assert selector["schema"]["type"] == "boolean" and selector["schema"]["default"] is False
    parameters.remove(selector)
    assert fingerprint(path) == expected["contract"]["paths"][workbench]
    expected["contract"]["paths"][workbench] = fingerprint(normalize(app.openapi()["paths"][workbench]))
    # The device-signed attachment registration already exists on the base
    # branch. Pin that one route and input separately from the text handoff.
    attachments = json.loads(Path(__file__).with_name("host_attachment_contract_delta.json").read_text())
    assert set(attachments["paths"]) == {"/api/v1/hosts/devices/{device_id}/attachments"}
    assert set(attachments["schemas"]) == {"AttachmentChange"}
    for category in ("paths", "schemas"):
        assert not attachments[category].keys() & expected["contract"][category].keys()
        expected["contract"][category].update(attachments[category])
    guest = json.loads(Path(__file__).with_name("host_guest_contract_delta.json").read_text())
    assert set(guest) == {"/api/v1/hosts/guests/{guest_id}/enrollment"}
    assert not guest.keys() & expected["contract"]["paths"].keys()
    expected["contract"]["paths"].update(guest)
    handoffs = json.loads(Path(__file__).with_name("host_handoff_contract_delta.json").read_text())
    assert set(handoffs["paths"]) == {
        "/api/v1/projects/{project_id}/host/sessions/{session_id}/handoffs",
        "/api/v1/projects/{project_id}/host/handoffs/{handoff_id}",
        "/api/v1/projects/{project_id}/host/handoffs/{handoff_id}/fork",
    }
    assert set(handoffs["schemas"]) == {"HostHandoffPublish", "HostHandoffFork"}
    for category in ("paths", "schemas"):
        assert not handoffs[category].keys() & expected["contract"][category].keys()
        expected["contract"][category].update(handoffs[category])
    actual = contract(app.openapi())
    differences = {category: {name: [expected["contract"][category].get(name), actual[category].get(name)]
        for name in expected["contract"][category].keys() | actual[category].keys()
        if expected["contract"][category].get(name) != actual[category].get(name)} for category in actual}
    assert actual == expected["contract"], json.dumps(differences, sort_keys=True)


@pytest.mark.parametrize("retired", ["/synchronize", "/sandbox-endpoint"])
def test_retired_entry_points_are_not_registered(retired):
    from src.main import app

    assert not [route.path for route in app.routes if retired in route.path]


def test_access_domain_kind_and_target_are_serialized_without_legacy_provider():
    from datetime import datetime
    from types import SimpleNamespace
    from unittest.mock import Mock

    from src.platform.access.models import AccessSurface
    from src.platform.access.public_router import list_project_access_surfaces
    from src.shared_types.repository_target import ProjectRootTarget

    surface = AccessSurface(
        id="surface-1",
        target=ProjectRootTarget(project_id="project-1"),
        kind="cli",
        name="CLI",
        direction="bidirectional",
        config={},
        policy={},
        oauth_connection_id=None,
        trigger={"type": "manual"},
        status="active",
        last_run_at=None,
        last_run_id=None,
        error_message=None,
        created_by="user-1",
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )
    service = Mock()
    service.list.return_value = [surface]
    response = list_project_access_surfaces(
        kind="cli",
        direction=None,
        authorized=SimpleNamespace(project=SimpleNamespace(id="project-1")),
        service=service,
    )
    payload = response.model_dump(mode="json")
    assert payload["data"][0]["kind"] == "cli"
    assert payload["data"][0]["target"] == {"kind": "project_root", "project_id": "project-1"}
    assert "provider" not in payload["data"][0]
    # Read the domain inventory, then reject unexpected historical source rows;
    # silently filtering them would turn required repair into empty success.
    service.list.assert_called_once_with(
        "project-1", kind="cli", direction=None, access_surface_only=False
    )
    assert payload["message"] == "Access surfaces listed"


def test_run_binding_id_is_authorized_and_serialized_at_http_boundary(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock

    from src.platform.auth.models import CurrentUser
    from src.platform.synchronize import router
    from src.platform.synchronize.public_router import get_synchronize_run
    from src.platform.synchronize.run_repository import SyncRun
    from tests.authorization_fakes import authorization_for

    run = SyncRun(id="run-1", synchronize_binding_id="source-1", stdout="hello")
    repository = Mock()
    repository.get_by_id.return_value = run
    monkeypatch.setattr(router, "_get_run_repo", lambda: repository)
    service = Mock()
    service.repository.get_by_id.return_value = SimpleNamespace(
        id="source-1", project_id="project-1"
    )
    response = get_synchronize_run(
        "run-1",
        service=service,
        authorization=authorization_for("project-1", role="viewer"),
        current_user=CurrentUser(user_id="user-1", role="authenticated"),
    )
    payload = response.model_dump(mode="json")["data"]
    assert payload["synchronize_binding_id"] == "source-1"
    assert "connection_id" not in payload and "access_point_id" not in payload
    assert payload["stdout"] == "hello"
    service.repository.get_by_id.assert_called_once_with("source-1")
