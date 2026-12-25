'use client';

import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import useSWR from 'swr';
import {
  getOrganizations,
  getMembers,
  type OrganizationInfo,
  type OrgMember,
} from '@/lib/organizationsApi';
import { useAuth } from '@/contexts/SupabaseAuthProvider';

interface OrganizationContextValue {
  orgs: OrganizationInfo[];
  currentOrg: OrganizationInfo | null;
  isLoading: boolean;
  /** Set when the org list failed to load — lets pages show an error/retry
   *  state instead of spinning forever waiting for a `currentOrg` that will
   *  never arrive. */
  error: Error | null;
  switchOrg: (orgId: string) => void;
  refreshOrgs: () => Promise<void>;
}

const OrganizationContext = createContext<OrganizationContextValue | null>(null);
const EMPTY_ORGS: OrganizationInfo[] = [];
const EMPTY_MEMBERS: OrgMember[] = [];

export function OrganizationProvider({ children }: { children: React.ReactNode }) {
  const { session, userId, isAuthReady } = useAuth();
  const [selection, setSelection] = useState<{ userId: string; orgId: string } | null>(null);

  const {
    data: orgs = EMPTY_ORGS,
    isLoading: isOrgsLoading,
    error: orgsError,
    mutate: mutateOrgs,
  } = useSWR(
    session && userId ? ['organizations', userId] : null,
    () => getOrganizations(),
    { dedupingInterval: 30000, revalidateOnFocus: false }
  );

  // Select in the render that receives the list, not one effect/render later.
  // Stored preferences are hints only and must belong to the authorized list.
  // localStorage is partitioned by web origin. Also separate API environments
  // when a single local frontend is pointed at different backends.
  const environment = process.env.NEXT_PUBLIC_API_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
  const storageKey = `puppyone_current_org:${environment ? environment + ':' : ''}${userId}`;
  let stored: string | null = null;
  try {
    stored = typeof window !== 'undefined' ? localStorage.getItem(storageKey) : null;
  } catch { /* Storage can be disabled; selection remains usable. */ }
  const preferredId = selection?.userId === userId ? selection.orgId : stored;
  const defaults = orgs.filter(o => o.is_default);
  const fallback = orgs.length === 1 ? orgs : defaults;
  const currentOrg = orgs.find(o => o.id === preferredId)
    ?? (fallback.length === 1 ? fallback[0] : null) ?? null;
  const currentOrgId = currentOrg?.id;

  const refreshOrgs = useCallback(async () => {
    await mutateOrgs();
  }, [mutateOrgs]);

  useEffect(() => {
    if (!userId || !session || isOrgsLoading || orgsError) return;
    if (selection?.userId === userId && selection.orgId !== currentOrgId) setSelection(null);
    try {
      if (currentOrgId) localStorage.setItem(storageKey, currentOrgId);
      else localStorage.removeItem(storageKey);
    } catch { /* optional */ }
  }, [currentOrgId, storageKey, userId, selection, session, isOrgsLoading, orgsError]);

  const switchOrg = useCallback((orgId: string) => {
    if (userId && orgId && orgs.some(org => org.id === orgId)) setSelection({ userId, orgId });
  }, [orgs, userId]);

  return (
    <OrganizationContext.Provider
      value={{
        orgs,
        currentOrg,
        isLoading: !isAuthReady || isOrgsLoading,
        error: (orgsError as Error) ?? null,
        switchOrg,
        refreshOrgs,
      }}
    >
      {children}
    </OrganizationContext.Provider>
  );
}

export function useOrganization({ includeMembers = false } = {}) {
  const ctx = useContext(OrganizationContext);
  const { userId } = useAuth();
  const orgId = ctx?.currentOrg?.id;
  // Only Team / member management needs the member directory. Merely mounting
  // the workspace must not enumerate every member (and their profile lookups).
  const { data: members = EMPTY_MEMBERS, isLoading, error, mutate } = useSWR(
    includeMembers && userId && orgId ? ['org-members', userId, orgId] : null,
    () => getMembers(orgId!),
    { dedupingInterval: 30000, revalidateOnFocus: false },
  );
  const refreshMembers = useCallback(async () => { await mutate(); }, [mutate]);
  if (!ctx) {
    throw new Error('useOrganization must be used within OrganizationProvider');
  }
  return {
    ...ctx,
    members,
    myRole: members.find(member => member.user_id === userId)?.role ?? null,
    isMembersLoading: includeMembers && (ctx.isLoading || isLoading),
    membersError: error,
    refreshMembers,
  };
}
