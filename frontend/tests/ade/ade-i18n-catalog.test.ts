import { describe, expect, it } from 'vitest';
import { ADE_EN, ADE_ZH } from '@/features/ade/i18nCatalog';

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();

describe('ADE string catalog', () => {
  it('has Chinese for every English string, with the same placeholders', () => {
    const missing = Object.keys(ADE_EN).filter(key => !(key in ADE_ZH));
    expect(missing).toEqual([]);
    for (const [key, en] of Object.entries(ADE_EN)) {
      expect([key, placeholders(ADE_ZH[key as keyof typeof ADE_EN] ?? '')]).toEqual([key, placeholders(en)]);
    }
  });
});
