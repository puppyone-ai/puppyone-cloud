import type { OrganizationInfo } from '@/lib/organizationsApi';
import { projectAllows, type ProjectInfo } from '@/lib/projectsApi';
import type { AdeCreatingMachine, CloudMachineCatalogItem } from '../types';

export function spaceDisplayName(org: OrganizationInfo, personalLabel: string): string {
  return (org.is_default ?? org.type === 'personal') ? personalLabel : org.name;
}

export function isTeamOrg(org: OrganizationInfo | undefined): boolean {
  return Boolean(org && ((org.member_count ?? 1) > 1 || org.type === 'team'));
}

/** Only a catalog machine can be entered. A creation always opens its status instead. */
export type MachineRow =
  | { kind: 'creation'; key: string; creation: AdeCreatingMachine }
  | { kind: 'machine'; key: string; machine: CloudMachineCatalogItem };

/**
 * Reconcile the single local creation with the already ID-deduplicated project list.
 * Keep its row in the same place through POST, catalog refresh and first wake.
 * A later wake of an existing (cold) computer does not make it a creation.
 */
export function buildMachineCatalog({
  projects, orgs, personalLabel, fallbackOrgId, sessionsLoaded, sessionsLoading, creation,
}: {
  projects: readonly ProjectInfo[];
  orgs: readonly OrganizationInfo[];
  personalLabel: string;
  fallbackOrgId: string;
  sessionsLoaded: Record<string, boolean>;
  sessionsLoading: Record<string, boolean>;
  creation: AdeCreatingMachine | null;
}) {
  const orgById = new Map(orgs.map(o => [o.id, o]));
  const machines: CloudMachineCatalogItem[] = projects
    .filter(project => {
      if (!creation) return true;
      if (creation.project) return project.id !== creation.project.id;
      // A parallel list read can beat the create response. Until we have an ID,
      // defer new entries in this org rather than guessing identity from a name.
      return (project.org_id ?? fallbackOrgId) !== creation.orgId || creation.knownIds.has(project.id);
    })
    .sort((a, b) => {
      const at = a.updated_at ? Date.parse(a.updated_at) : 0;
      const bt = b.updated_at ? Date.parse(b.updated_at) : 0;
      return bt - at || a.name.localeCompare(b.name);
    })
    .map(project => {
      const orgId = project.org_id ?? fallbackOrgId;
      const org = orgById.get(orgId);
      return {
        id: project.id,
        orgId,
        spaceLabel: orgs.length > 1 && org ? spaceDisplayName(org, personalLabel) : undefined,
        name: project.name,
        description: project.description,
        visibility: project.visibility,
        updatedAt: project.updated_at,
        canDelete: projectAllows(project, 'project.delete'),
        canManage: projectAllows(project, 'project.settings.manage'),
        canWrite: projectAllows(project, 'content.write'),
        canRun: projectAllows(project, 'agent.run'),
        isTeamSpace: isTeamOrg(org),
        sessions: [],
        sessionsLoaded: Boolean(sessionsLoaded[project.id]),
        // Not loaded yet reads as loading: "Empty" is only said after the list came back.
        sessionsLoading: Boolean(sessionsLoading[project.id]) || !sessionsLoaded[project.id],
      };
    });

  const machineRows: MachineRow[] = machines.map(machine => ({ kind: 'machine', key: machine.id, machine }));
  if (creation) machineRows.unshift({ kind: 'creation', key: `creating:${creation.operationId}`, creation });
  return { machines, machineRows };
}
