import { describe, expect, it } from 'vitest';
import {
  COMPUTER_COLORS,
  COMPUTER_SHAPES,
  computerMarkBodyHex,
  uniqueDefaultComputerName,
} from '@/features/ade/computer/computerShapes';
import {
  LIVERY_LABELS,
  liveryBannerForeground,
  liveryEdgeScrimGradient,
  liveryIsDark,
} from '@/features/ade/livery/liveryHelpers';
import { formatLiverySerial, rerollLiverySeed } from '@/features/ade/livery/liveryEngine';

describe('ADE Rust parity helpers (ComputerMark & Livery)', () => {
  it('defines all 12 Hall-of-Fame computer shapes and 8 curated colors', () => {
    expect(COMPUTER_SHAPES).toHaveLength(12);
    expect(COMPUTER_COLORS).toHaveLength(8);
    expect(computerMarkBodyHex(0x5f6670, false)).toBe('#5f6670');
    expect(computerMarkBodyHex(0x5f6670, true)).toBe('#8a929e');
  });

  it('generates unique default computer names when collisions exist', () => {
    expect(uniqueDefaultComputerName('imacg3', [])).toBe('Bondi');
    expect(uniqueDefaultComputerName('imacg3', ['Bondi'])).toBe('Bondi 2');
    expect(uniqueDefaultComputerName('imacg3', ['Bondi', 'Bondi 2'])).toBe('Bondi 3');
  });

  it('matches Rust livery darkness, edge scrim, serial formatting, and reroll math', () => {
    expect(liveryIsDark('stars', 42)).toBe(true);
    expect(liveryIsDark('signal', 42)).toBe(true);
    expect(liveryIsDark('topo', 42)).toBe(false);
    expect(liveryIsDark('crackle', 42)).toBe(false);
    // Exact Rust Camo palette polarity via seed % 4:
    // woodland (0.391 < 0.50 -> dark), desert (0.640 -> light),
    // urban (0.533 >= 0.50 -> light), arctic (0.761 -> light)
    expect(liveryIsDark('camo', 0)).toBe(true);
    expect(liveryIsDark('camo', 1)).toBe(false);
    expect(liveryIsDark('camo', 2)).toBe(false);
    expect(liveryIsDark('camo', 3)).toBe(false);
    expect(LIVERY_LABELS.stars).toBe('Star map');
    expect(liveryEdgeScrimGradient('stars', 42)).toContain('0.18');
    expect(liveryBannerForeground(true).ink).toBe('rgba(255, 255, 255, 0.96)');
    expect(liveryBannerForeground(false).ink).toBe('rgba(26, 29, 33, 0.94)');
    expect(formatLiverySerial(42)).toBe('No.0042');
    expect(rerollLiverySeed(42)).toBe((42 * 48271 + 7) % 10_000);
  });
});
