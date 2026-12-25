"""A principal, a target and a delegated identity must stay bound to the grant."""
from dataclasses import replace

import pytest

from src.exceptions import PermissionException
from src.platform.authorization.service import AuthorizationService
from src.shared_types.grants import (
    AccessCapability as Op, HumanPrincipal, ProjectAction, RuntimeGrant,
    RuntimeMode, RuntimePrincipal,
)
from src.shared_types.repository_target import ProjectRootTarget, ResolvedRepositoryView, ScopeTarget


def facts():
    return {
        "checked_at": "2026-12-20T00:00:00Z",
        "grant": {
            "id": "invite", "registration_id": "bot", "org_id": "org", "project_id": "repo",
            "state": "active", "approved_by": "admin", "revision": 4, "target_kind": "workspace",
            "workbench_id": "machine", "capabilities": ["workspace.read", "workspace.write", "workspace.shell"],
            "channels": ["ssh"], "starts_at": "2026-12-19T00:00:00Z", "expires_at": "2026-12-21T00:00:00Z",
        },
        "registration": {"state": "active", "id": "bot", "owner_user_id": "external"},
        "authority": {"project_id": "repo", "org_id": "org", "visibility": "private",
                      "org_role": "member", "project_role": "admin", "project_member_org_id": "org"},
    }


def test_human_grant_cannot_be_relabelled_as_another_actor_or_tenant():
    grant = AuthorizationService.authorize_facts(
        facts()["authority"], "repo", "admin", ProjectAction.CONTENT_WRITE,
    )
    request = grant.request(ProjectAction.CONTENT_READ)
    assert request.permitted_by(grant)
    assert not replace(request, principal=HumanPrincipal("other")).permitted_by(grant)
    assert not replace(request, resource=replace(request.resource, org_id="other")).permitted_by(grant)
    assert not replace(request, on_behalf_of=HumanPrincipal("admin")).permitted_by(grant)


def test_delegated_machine_is_bound_to_its_view_and_never_gets_a_project_role():
    target = ScopeTarget("repo", "src")
    grant = RuntimeGrant(
        RuntimePrincipal("surface", "mcp"), target,
        ResolvedRepositoryView(target, "src", (), "r"), RuntimeMode.READ_WRITE,
        on_behalf_of=HumanPrincipal("alice"),
    )
    read = grant.request(Op.REPOSITORY_READ)
    assert read.permitted_by(grant)
    assert grant.mode is RuntimeMode.READ
    assert not grant.can_write
    with pytest.raises(ValueError):
        replace(grant, principal=replace(grant.principal, access_grant_id="invite"))
    assert not replace(read, on_behalf_of=HumanPrincipal("admin")).permitted_by(grant)
    assert not replace(read, resource=ProjectRootTarget("repo")).permitted_by(grant)
    assert not replace(read, action=ProjectAction.MEMBERS_MANAGE).permitted_by(grant)
    assert not replace(read, action=Op.WORKSPACE_SHELL).permitted_by(grant)


def test_external_registration_does_not_impersonate_the_approver():
    grant = AuthorizationService.authorize_delegated(
        facts(), "ssh", grant_id="invite", action=Op.WORKSPACE_SHELL, project="repo", workbench="machine"
    )
    req = grant.request(Op.WORKSPACE_SHELL)
    assert req.principal.principal_id == "bot"
    assert req.on_behalf_of is None
    assert req.permitted_by(grant)
    assert not replace(req, on_behalf_of=HumanPrincipal("admin")).permitted_by(grant)
    assert not replace(req, resource=replace(req.resource, revision=3)).permitted_by(grant)
    assert not replace(req, action=Op.WORKSPACE_WAKE).permitted_by(grant)
    for mismatch in [dict(grant_id="another"), dict(action=Op.WORKSPACE_WAKE), dict(project="other"),
                     dict(workbench="other"), dict(action=ProjectAction.MEMBERS_MANAGE)]:
        with pytest.raises(PermissionException):
            AuthorizationService.authorize_delegated(facts(), "ssh", **mismatch)


@pytest.mark.parametrize("section,key,value", [
    ("authority", "project_role", "viewer"), ("grant", "org_id", "other"),
    ("grant", "state", "revoked"), ("registration", "state", "disabled"),
    ("grant", "expires_at", "2026-12-20T00:00:00Z"),
])
def test_external_admission_rechecks_authority(section, key, value):
    snapshot = facts()
    snapshot[section][key] = value
    with pytest.raises(PermissionException):
        AuthorizationService.authorize_delegated(snapshot, "ssh", action=Op.WORKSPACE_SHELL)
