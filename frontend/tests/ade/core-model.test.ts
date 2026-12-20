import { describe, expect, it } from 'vitest';
import { authorizedComputers, buildMachineCatalog, matchesComputer, spaceDisplayName } from '@/features/ade/store/machineCatalog';
import type { OrganizationInfo } from '@/lib/organizationsApi';
import type { ProjectInfo } from '@/lib/projectsApi';

const org = (id: string): OrganizationInfo => ({
  id, name: 'Design', slug: id, plan: 'team_v2', seat_limit: 1, created_at: '', role: 'member',
});
const a = { ...org('a'), is_default: true };
const b = org('b');
const computer: ProjectInfo = { id: 'pc', name: 'Same', org_id: 'a', capabilities: ['content.read'] };

describe('organization membership and computer identity', () => {
  it('allows the same names, keeps stable IDs and never treats a default team as personal', () => {
    const { machines } = buildMachineCatalog({
      projects: [computer, { ...computer, id: 'pc2', org_id: 'b' }, computer],
      orgs: [a, b], personalLabel: 'Personal', sessionsLoaded: {}, sessionsLoading: {}, creation: null,
    });
    expect(machines.map(m => [m.id, m.orgId, m.canWrite, m.canManage])).toEqual([
      ['pc', 'a', false, false], ['pc2', 'b', false, false],
    ]);
    expect(spaceDisplayName(a, 'Personal')).toBe('Design');
    expect(spaceDisplayName({ ...a, type: 'personal', member_count: 2 }, 'Personal')).toBe('Design');
  });

  it('accepts both contract versions only when the identity and owner agree', () => {
    const identity = { kind: 'cloud' as const, id: 'pc', organization_id: 'a' };
    expect(matchesComputer(computer, 'a')).toBe(true);
    expect(matchesComputer({ ...computer, computer: identity }, 'a')).toBe(true);
    expect(matchesComputer({ ...computer, computer: { ...identity, id: 'other' } })).toBe(false);
    expect(matchesComputer({ ...computer, computer: { ...identity, organization_id: 'b' } })).toBe(false);
    expect(matchesComputer({ ...computer, org_id: undefined })).toBe(false);
    expect(matchesComputer({ ...computer, id: '../other' })).toBe(false);
    expect(matchesComputer(computer, 'b')).toBe(false);
  });

  it('drops revoked computers and conflicting grants regardless of row order', () => {
    expect(authorizedComputers([computer], [b])).toEqual([]);
    for (const conflict of [{ ...computer, org_id: 'b' }, { ...computer, capabilities: ['content.write'] }]) {
      expect(authorizedComputers([computer, conflict, computer], [a, b])).toEqual([]);
      expect(authorizedComputers([conflict, computer], [a, b])).toEqual([]);
    }
  });
});
