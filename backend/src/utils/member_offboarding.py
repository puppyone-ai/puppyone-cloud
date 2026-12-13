"""Lightweight dependency-inverted hook registry for member offboarding cleanup."""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable

logger = logging.getLogger(__name__)

ProjectRemovedHook = Callable[[str, str], Awaitable[None]]
OrgRemovedHook = Callable[[str, str], Awaitable[None]]

_PROJECT_HOOKS: list[ProjectRemovedHook] = []
_ORG_HOOKS: list[OrgRemovedHook] = []


def register_project_member_removed_hook(hook: ProjectRemovedHook) -> None:
    if hook not in _PROJECT_HOOKS:
        _PROJECT_HOOKS.append(hook)


def register_org_member_removed_hook(hook: OrgRemovedHook) -> None:
    if hook not in _ORG_HOOKS:
        _ORG_HOOKS.append(hook)


async def notify_project_member_removed(project_id: str, user_id: str) -> None:
    for hook in list(_PROJECT_HOOKS):
        try:
            await hook(project_id, user_id)
        except Exception:
            logger.warning(
                "project_member_offboarding_hook_failed",
                extra={"project_id": project_id, "user_id": user_id},
                exc_info=True,
            )


async def notify_org_member_removed(org_id: str, user_id: str) -> None:
    for hook in list(_ORG_HOOKS):
        try:
            await hook(org_id, user_id)
        except Exception:
            logger.warning(
                "org_member_offboarding_hook_failed",
                extra={"org_id": org_id, "user_id": user_id},
                exc_info=True,
            )
