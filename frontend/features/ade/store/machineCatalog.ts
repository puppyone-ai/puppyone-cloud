import type { OrganizationInfo } from '@/lib/organizationsApi';
import { projectAllows, type ProjectInfo } from '@/lib/projectsApi';
import type { AdeCreatingMachine, CloudMachineCatalogItem } from '../types';

export function spaceDisplayName(org: OrganizationInfo, personalLabel: string): string {
  // The default organization is a navigation preference, not ownership.
  return org.type === 'personal' && (org.member_count ?? 1) === 1 ? personalLabel : org.name;
}

export function isTeamOrg(org: OrganizationInfo | undefined): boolean {
  return Boolean(org && (org.type !== 'personal' || (org.member_count ?? 1) > 1));
}

type OwnedComputer = ProjectInfo & { org_id: string };

/** Use only the record's owner, never the currently selected organization. */
export function matchesComputer(row: ProjectInfo, organizationId?: string): row is OwnedComputer {
  const key = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
  return key(row.id) && key(row.org_id)
    && (organizationId === undefined || row.org_id === organizationId)
    && (row.computer === undefined || (row.computer?.kind === 'cloud'
      && row.computer.id === row.id && row.computer.organization_id === row.org_id));
}

export function authorizedComputers(rows: readonly ProjectInfo[], orgs: readonly OrganizationInfo[]) {
  const memberships = new Set(orgs.map(o => o.id));
  const grants = (row: ProjectInfo) => JSON.stringify([...new Set(row.capabilities ?? [])].sort());
  const byId = new Map<string, OwnedComputer | null>();
  for (const row of rows) {
    const prior = byId.get(row.id);
    if (!matchesComputer(row) || !memberships.has(row.org_id) || prior === null
        || (prior && (prior.org_id !== row.org_id || prior.effective_role !== row.effective_role
          || prior.grant_source !== row.grant_source
          || grants(prior) !== grants(row)))) {
      byId.set(row.id, null);
    } else if (!prior) {
      byId.set(row.id, row);
    }
  }
  return [...byId.values()].filter((row): row is OwnedComputer => row !== null);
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
  projects, orgs, personalLabel, sessionsLoaded, sessionsLoading, creation,
}: {
  projects: readonly ProjectInfo[];
  orgs: readonly OrganizationInfo[];
  personalLabel: string;
  sessionsLoaded: Record<string, boolean>;
  sessionsLoading: Record<string, boolean>;
  creation: AdeCreatingMachine | null;
}) {
  const orgById = new Map(orgs.map(o => [o.id, o]));
  const machines: CloudMachineCatalogItem[] = authorizedComputers(projects, orgs)
    .filter(project => {
      if (!creation) return true;
      if (creation.project) return project.id !== creation.project.id;
      // A parallel list read can beat the create response. Until we have an ID,
      // defer new entries in this org rather than guessing identity from a name.
      return project.org_id !== creation.orgId || creation.knownIds.has(project.id);
    })
    .sort((a, b) => {
      const at = a.updated_at ? Date.parse(a.updated_at) : 0;
      const bt = b.updated_at ? Date.parse(b.updated_at) : 0;
      return bt - at || a.name.localeCompare(b.name);
    })
    .map(project => {
      const orgId = project.org_id;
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
