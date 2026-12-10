import { describe, expect, it } from 'vitest';
import {
  MAX_CARD_PANES,
  combineTrees,
  countLeaves,
  layoutMinimapRects,
  leafNode,
  listLeafSessionIds,
  movePaneToEdge,
  removePane,
  setRatioAtPath,
  splitPane,
} from '@/features/ade/store/paneTree';

describe('ADE PaneTree', () => {
  it('splits up to MAX_CARD_PANES (6) and refuses a 7th leaf', () => {
    let tree = leafNode('s1');
    tree = splitPane(tree, 's1', 's2', 'horizontal');
    tree = splitPane(tree, 's2', 's3', 'vertical');
    tree = splitPane(tree, 's3', 's4', 'horizontal');
    tree = splitPane(tree, 's4', 's5', 'vertical');
    tree = splitPane(tree, 's5', 's6', 'horizontal');
    expect(countLeaves(tree)).toBe(MAX_CARD_PANES);

    const unchanged = splitPane(tree, 's6', 's7', 'horizontal');
    expect(countLeaves(unchanged)).toBe(MAX_CARD_PANES);
    expect(listLeafSessionIds(unchanged)).toEqual(['s1', 's2', 's3', 's4', 's5', 's6']);
  });

  it('removes panes cleanly and collapses parent split nodes', () => {
    let tree = splitPane(leafNode('s1'), 's1', 's2', 'horizontal');
    tree = splitPane(tree, 's2', 's3', 'vertical');
    const afterRemove = removePane(tree, 's2');
    expect(afterRemove).not.toBeNull();
    expect(listLeafSessionIds(afterRemove!)).toEqual(['s1', 's3']);
    expect(removePane(leafNode('only'), 'only')).toBeNull();
  });

  it('clamps split ratios between 0.1 and 0.9', () => {
    const tree = splitPane(leafNode('a'), 'a', 'b', 'horizontal');
    const tooSmall = setRatioAtPath(tree, [], 0.01);
    expect(tooSmall.kind === 'split' && tooSmall.ratio).toBe(0.1);
    const tooLarge = setRatioAtPath(tree, [], 0.99);
    expect(tooLarge.kind === 'split' && tooLarge.ratio).toBe(0.9);
  });

  it('moves a pane to any edge of another pane', () => {
    const tree = splitPane(leafNode('a'), 'a', 'b', 'horizontal');
    const moved = movePaneToEdge(tree, 'b', 'a', 'top');
    expect(moved.kind).toBe('split');
    if (moved.kind === 'split') {
      expect(moved.axis).toBe('vertical');
      expect(listLeafSessionIds(moved)).toEqual(['b', 'a']);
    }
  });

  it('combines trees up to the 6-pane cap and projects minimap rects', () => {
    const left = splitPane(leafNode('a'), 'a', 'b', 'vertical');
    const right = splitPane(leafNode('c'), 'c', 'd', 'horizontal');
    const combined = combineTrees(left, right, 'horizontal');
    expect(countLeaves(combined)).toBe(4);

    const rects = layoutMinimapRects(combined);
    expect(rects).toHaveLength(4);
    for (const r of rects) {
      expect(r.w).toBeGreaterThan(0);
      expect(r.h).toBeGreaterThan(0);
    }
  });
});
