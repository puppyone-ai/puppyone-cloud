"""Project HTTP presentation helpers shared across application domains."""

from src.shared_types.grants import ProjectGrant
from src.platform.project.models import Project
from src.platform.project.schemas import ProjectOut


def project_to_out(
    project: Project,
    grant: ProjectGrant,
    *,
    access_point_count: int | None = 0,
    computer_platform: str = "linux",
) -> ProjectOut:
    """Project metadata only; content remains in the Content API."""

    if project.id != grant.project_id or project.org_id != grant.org_id:
        # A grant may never be applied to a row from a different organization.
        raise ValueError("Computer and authorization identities disagree")
    return ProjectOut(
        id=str(project.id),
        name=project.name,
        description=project.description,
        org_id=project.org_id,
        visibility=project.visibility,
        bound_git_branch=getattr(project, "bound_git_branch", "main"),
        appearance=getattr(project, "appearance", None),
        updated_at=project.updated_at.isoformat() if project.updated_at else None,
        access_point_count=access_point_count,
        computer_platform=computer_platform,
        **grant.as_api_fields(),
    )
