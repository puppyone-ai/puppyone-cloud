import { describe, expect, it } from 'vitest';
import { resolveTargetMachineId } from '@/features/ade/store/machineSelection';
import type { CloudMachineCatalogItem } from '@/features/ade/types';

const machine = (id: string) => ({ id }) as CloudMachineCatalogItem;

describe('which computer the ADE shows', () => {
  it('prefers the URL, then the active computer, then the last visit', () => {
    const machines = [machine('a'), machine('b'), machine('c')];
    expect(resolveTargetMachineId(machines, { initialProjectId: 'c', currentActiveId: 'b', catalogSettled: true })).toBe('c');
    expect(resolveTargetMachineId(machines, { currentActiveId: 'b', restoredProjectId: 'c', catalogSettled: true })).toBe('b');
    expect(resolveTargetMachineId(machines, { restoredProjectId: 'c', catalogSettled: true })).toBe('c');
  });

  it('waits for the remembered computer while organizations are still loading', () => {
    expect(resolveTargetMachineId([machine('a')], { restoredProjectId: 'c', catalogSettled: false })).toBeNull();
  });

  it('falls back to the first computer once the catalog is complete', () => {
    expect(resolveTargetMachineId([machine('a')], { restoredProjectId: 'gone', catalogSettled: true })).toBe('a');
    expect(resolveTargetMachineId([machine('a')], { catalogSettled: false })).toBe('a');
  });
});
