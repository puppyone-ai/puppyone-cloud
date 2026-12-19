import type { ReactNode } from 'react';
const org = { id: 'org-1', name: 'Personal', slug: 'personal', type: 'personal', plan: 'free', seat_limit: 1, created_at: '2026-12-01', member_count: 1 };
const value = { orgs: [org], currentOrg: org, switchOrg() {}, refreshOrgs: async () => {}, isLoading: false, error: null,
  members: [], myRole: 'owner', isMembersLoading: false, membersError: null, refreshMembers: async () => {} };
export function useOrganization() { return value as any; }
export function OrganizationProvider({ children }: { children: ReactNode }) { return <>{children}</>; }
