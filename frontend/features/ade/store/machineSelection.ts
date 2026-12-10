import type { CloudMachineCatalogItem } from '../types';

/**
 * The computer to show: the one the URL names, the active one, then the one
 * active on the last visit. Organizations load one by one, so the first
 * computer is only a fallback once every organization has loaded.
 */
export function resolveTargetMachineId(
  machines: readonly CloudMachineCatalogItem[],
  {
    initialProjectId,
    currentActiveId,
    restoredProjectId,
    catalogSettled,
  }: {
    initialProjectId?: string | null;
    currentActiveId?: string | null;
    restoredProjectId?: string | null;
    catalogSettled: boolean;
  },
): string | null {
  const known = (id: string | null | undefined): id is string => Boolean(id && machines.some(m => m.id === id));
  if (known(initialProjectId)) return initialProjectId;
  if (known(currentActiveId)) return currentActiveId;
  if (known(restoredProjectId)) return restoredProjectId;
  if ((initialProjectId || restoredProjectId) && !catalogSettled) return null;
  return machines[0]?.id ?? null;
}
