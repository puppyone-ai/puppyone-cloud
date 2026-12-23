import catalog from '@/generated/provider-marks.json';

export type ProviderId = keyof typeof catalog.marks;
const aliases = new Map(Object.entries(catalog.keys) as [string, ProviderId][]);

// Resolve presentation keys only. Runtime availability is decided by the host.
export function providerMarkId(key: string) {
  return aliases.get(key.trim().toLowerCase());
}

export function providerMark(key: string) {
  const id = providerMarkId(key);
  return id ? catalog.marks[id] : undefined;
}

export const hostedArtwork = catalog.marks[catalog.keys.hosted as ProviderId].brand;
