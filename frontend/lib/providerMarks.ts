import catalog from '@/generated/provider-marks.json';

export type ProviderId = keyof typeof catalog.marks;
const aliases = new Map(Object.entries(catalog.keys) as [string, ProviderId][]);

// Resolve presentation keys only. Runtime availability is decided by the host.
export function providerMark(key: string) {
  const id = aliases.get(key.trim().toLowerCase());
  return id ? catalog.marks[id] : undefined;
}

export const hostedArtwork = catalog.marks[catalog.keys.hosted as ProviderId].brand;
