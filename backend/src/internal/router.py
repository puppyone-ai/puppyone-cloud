"""
Internal API Router
Called by internal services (e.g., MCP Server), authenticated via SECRET
"""

from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request

from src.content.table.dependencies import get_table_service
from src.exceptions import AppException
from src.internal.dependencies import verify_internal_secret
from src.platform.authorization.service import redacted_project_ref
from src.platform.billing.facts import BillingFactsService
from src.platform.billing.operations import BillingOperationRepository
from src.platform.entitlements.dependencies import get_entitlement_service
from src.platform.entitlements.models import EntitlementUpsert
from src.platform.entitlements.service import EntitlementService
from src.platform.organization.repository import OrganizationRepository
from src.utils.logger import log_warning

router = APIRouter(prefix="/internal", tags=["internal"])

# Security manifest: every project-scoped internal endpoint must appear here and
# invoke one of the two actor guards before its first tenant operation. Tests
# compare this manifest to the router so additions cannot silently omit authz.
PROJECT_SCOPED_INTERNAL_ENDPOINTS = {
    "/internal/table/{table_id}",
    "/internal/tables/{table_id}/context-schema",
    "/internal/tables/{table_id}/context-data",
}


def _enforce_acting_user_project_access(
    request: Request,
    project_id: str,
    action=None,
) -> str:
    """SECURITY (C-3): Internal endpoints that operate on a project must
    declare WHICH user the call is being made on behalf of (via the
    X-Acting-User-Id header), and that user must have access to project_id.

    Without this check, anyone holding the internal secret (e.g. the mcp
    service, or an attacker who exfiltrated it) could read/write the hash
    tree of ANY project by varying project_id.

    Returns:
        acting_user_id (str)

    Raises:
        400 if X-Acting-User-Id is missing
        403 if the acting user has no access to project_id
    """
    if not project_id:
        raise HTTPException(status_code=400, detail="project_id is required")

    acting_user = request.headers.get("x-acting-user-id", "").strip()
    if not acting_user:
        raise HTTPException(
            status_code=400,
            detail=(
                "Internal endpoints operating on a project must declare X-Acting-User-Id header"
            ),
        )

    try:
        from src.platform.authorization.factory import build_authorization_service
        from src.shared_types.grants import ProjectAction

        selected_action = action or ProjectAction.CONTENT_READ
        allowed = build_authorization_service().allows(project_id, acting_user, selected_action)
    except Exception as e:
        log_warning(
            "[Internal] project access check error "
            f"project_ref={redacted_project_ref(project_id)} "
            f"error_type={type(e).__name__}"
        )
        raise HTTPException(
            status_code=503,
            detail="Project access check unavailable",
        ) from e

    if not allowed:
        log_warning(
            "[Internal] project authorization denied "
            f"project_ref={redacted_project_ref(project_id)}"
        )
        raise HTTPException(
            status_code=403,
            detail="Acting user is not a member of this project",
        )
    return acting_user




def _enforce_acting_user_table_access(
    request: Request, table_service, table_id: str, action=None
) -> str:
    """Resolve the project owning ``table_id`` and enforce acting-user access.

    The table context endpoints operate on project data by table_id; without
    this, any holder of the internal secret could read/write any project's
    table by varying table_id. Mirrors the node endpoints' project-access gate.
    """
    table = table_service.get_by_id(table_id)
    if not table:
        raise HTTPException(status_code=404, detail="Table not found")
    user_id = _enforce_acting_user_project_access(request, table.project_id, action=action)
    table_service.bind_user(user_id)
    return user_id




@router.post(
    "/billing/entitlements/upsert",
    summary="Upsert organization entitlement snapshot",
    dependencies=[Depends(verify_internal_secret)],
)
def upsert_organization_entitlements(
    payload: EntitlementUpsert,
    entitlement_service: EntitlementService = Depends(get_entitlement_service),
):
    acknowledgement = entitlement_service.publish(payload)
    # Replays must also finish a previously interrupted operation update. A
    # different quote's success can never settle or reopen this checkout.
    if payload.event_type in {"checkout.expired", "checkout.failed"} and payload.source_quote_id:
        operations = BillingOperationRepository()
        operation = operations.get_by_quote_id(payload.org_id, payload.source_quote_id)
        if operation is not None and (
            operation.kind == "checkout"
            or operation.request_payload.get("application_mode") == "checkout"
        ):
            operations.update_nonterminal(
                operation.id,
                {"status": "canceled", "completed_at": payload.effective_at.isoformat()},
            )
    return {
        "ok": True,
        "data": acknowledgement.model_dump(mode="json"),
    }


@router.get(
    "/billing/organizations/{org_id}/access",
    summary="Verify user can manage organization billing",
    dependencies=[Depends(verify_internal_secret)],
)
def verify_billing_organization_access(
    org_id: str,
    user_id: str = Query(..., description="Authenticated user id requesting billing changes"),
):
    member = OrganizationRepository().get_member(org_id, user_id)
    if not member:
        raise HTTPException(
            status_code=403,
            detail="User is not a member of this organization",
        )
    if member.role != "owner":
        raise HTTPException(
            status_code=403,
            detail="Organization owner role is required for billing changes",
        )
    organization = OrganizationRepository().get_by_id(org_id)
    return {
        "ok": True,
        "org_id": org_id,
        "user_id": user_id,
        "role": member.role,
        # Plans belong to spaces: PuppyPay sells Personal only to a personal
        # space and Team only to a team.
        "space_kind": (
            "personal" if organization and organization.personal_owner_id is not None else "team"
        ),
    }


@router.get(
    "/billing/organizations/{org_id}/facts",
    summary="Read non-financial organization billing facts for reconciliation",
    dependencies=[Depends(verify_internal_secret)],
)
def get_billing_organization_facts(org_id: str):
    facts = BillingFactsService().get(org_id)
    return {"ok": True, "data": facts.model_dump(mode="json")}


@router.get(
    "/table/{table_id}",
    summary="Get table metadata",
    description="Get table metadata by table_id (excluding data content)",
    dependencies=[Depends(verify_internal_secret)],
)
def get_table_metadata(
    table_id: str, request: Request, table_service=Depends(get_table_service)
):
    table = table_service.get_by_id(table_id)
    if not table:
        raise HTTPException(status_code=404, detail="Table not found")
    _enforce_acting_user_project_access(request, table.project_id)

    return {
        "id": table.id,
        "table_id": table.id,
        "name": table.name,
        "description": table.description,
        "project_id": table.project_id,
    }


# ============================================================
# New internal endpoints (more standardized naming, clearer parameters)
# ============================================================


@router.get(
    "/tables/{table_id}/context-schema",
    summary="Get table mount point data structure",
    description="Get structure by table_id + json_path (JSON Pointer), excluding actual values",
    dependencies=[Depends(verify_internal_secret)],
)
def get_table_context_schema(
    table_id: str,
    request: Request,
    json_path: str = Query(default="", description="Mount point JSON Pointer path"),
    table_service=Depends(get_table_service),
):
    try:
        from src.shared_types.grants import ProjectAction

        _enforce_acting_user_table_access(
            request, table_service, table_id, ProjectAction.CONTENT_READ
        )
        return table_service.get_context_structure(table_id=table_id, json_pointer_path=json_path)
    except HTTPException:
        raise
    except AppException as e:
        raise HTTPException(status_code=e.status_code, detail=e.message) from e
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.get(
    "/tables/{table_id}/context-data",
    summary="Get table mount point data (optional JMESPath query)",
    description="Get data by table_id + json_path; if query is provided, performs JMESPath query on the data",
    dependencies=[Depends(verify_internal_secret)],
)
def get_table_context_data(
    table_id: str,
    request: Request,
    json_path: str = Query(default="", description="Mount point JSON Pointer path"),
    query: str | None = Query(default=None, description="JMESPath query expression (optional)"),
    table_service=Depends(get_table_service),
):
    try:
        from src.shared_types.grants import ProjectAction

        _enforce_acting_user_table_access(
            request, table_service, table_id, ProjectAction.CONTENT_READ
        )
        if query:
            return table_service.query_context_data_with_jmespath(
                table_id=table_id, json_pointer_path=json_path, query=query
            )
        return table_service.get_context_data(table_id=table_id, json_pointer_path=json_path)
    except HTTPException:
        raise
    except AppException as e:
        raise HTTPException(status_code=e.status_code, detail=e.message) from e
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.post(
    "/tables/{table_id}/context-data",
    summary="Batch create elements at mount point",
    description="Create elements at mount point by table_id + json_path; writes by key for dict, appends content in order for list",
    dependencies=[Depends(verify_internal_secret)],
)
async def create_table_context_data(
    table_id: str,
    payload: dict[str, Any],
    request: Request,
    table_service=Depends(get_table_service),
):
    try:
        from src.shared_types.grants import ProjectAction

        _enforce_acting_user_table_access(
            request, table_service, table_id, ProjectAction.CONTENT_WRITE
        )
        json_path = payload.get("json_path", "")
        elements = payload.get("elements", [])
        data = await table_service.create_context_data(
            table_id=table_id,
            mounted_json_pointer_path=json_path,
            elements=elements,
        )
        return {"message": "Created successfully", "data": data}
    except HTTPException:
        raise
    except AppException as e:
        raise HTTPException(status_code=e.status_code, detail=e.message) from e
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.put(
    "/tables/{table_id}/context-data",
    summary="Batch update elements at mount point",
    description="Update elements by table_id + json_path; replaces by key for dict, treats key as index for list",
    dependencies=[Depends(verify_internal_secret)],
)
async def update_table_context_data(
    table_id: str,
    payload: dict[str, Any],
    request: Request,
    table_service=Depends(get_table_service),
):
    try:
        from src.shared_types.grants import ProjectAction

        _enforce_acting_user_table_access(
            request, table_service, table_id, ProjectAction.CONTENT_WRITE
        )
        json_path = payload.get("json_path", "")
        elements = payload.get("elements", [])
        data = await table_service.update_context_data(
            table_id=table_id, json_pointer_path=json_path, elements=elements
        )
        return {"message": "Updated successfully", "data": data}
    except HTTPException:
        raise
    except AppException as e:
        raise HTTPException(status_code=e.status_code, detail=e.message) from e
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


@router.delete(
    "/tables/{table_id}/context-data",
    summary="Batch delete elements at mount point",
    description="Delete keys by table_id + json_path; deletes by key for dict, treats key as index for list",
    dependencies=[Depends(verify_internal_secret)],
)
async def delete_table_context_data(
    table_id: str,
    payload: dict[str, Any],
    request: Request,
    table_service=Depends(get_table_service),
):
    try:
        from src.shared_types.grants import ProjectAction

        _enforce_acting_user_table_access(
            request, table_service, table_id, ProjectAction.CONTENT_WRITE
        )
        json_path = payload.get("json_path", "")
        keys = payload.get("keys", [])
        data = await table_service.delete_context_data(
            table_id=table_id, json_pointer_path=json_path, keys=keys
        )
        return {"message": "Deleted successfully", "data": data}
    except HTTPException:
        raise
    except AppException as e:
        raise HTTPException(status_code=e.status_code, detail=e.message) from e
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e)) from e


# Not registered: Sandbox endpoints are not offered as an access method.
def get_sandbox_endpoint_by_key(access_key: str = Body(..., embed=True)):
    from src.platform.access.adapters.sandbox_endpoint.repository import SandboxEndpointRepository

    repo = SandboxEndpointRepository()
    endpoint = repo.get_by_access_key(access_key)
    if not endpoint:
        raise HTTPException(
            status_code=404, detail="Sandbox endpoint not found for this access key"
        )
    if endpoint.get("status") != "active":
        raise HTTPException(status_code=403, detail="Sandbox endpoint is not active")

    mounts_data = []
    for m in endpoint.get("mounts", []):
        entry = {
            "path": m.get("path", ""),
            "mount_path": m.get("mount_path", "/workspace"),
            "permissions": m.get("permissions", {"read": True, "write": False, "exec": False}),
            "node_name": m.get("path", ""),
            "node_type": "",
        }
        mounts_data.append(entry)

    return {
        "endpoint": {
            "id": endpoint["id"],
            "name": endpoint["name"],
            "project_id": endpoint["project_id"],
            "runtime": endpoint.get("runtime", "alpine"),
            "provider": endpoint.get("provider", "docker"),
            "timeout_seconds": endpoint.get("timeout_seconds", 30),
            "resource_limits": endpoint.get("resource_limits", {}),
        },
        "mounts": mounts_data,
    }
