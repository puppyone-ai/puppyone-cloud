import type { PaneNode, SplitAxis } from '../types';

export const MAX_CARD_PANES = 6;
export const MIN_SPLIT_RATIO = 0.1;
export const MAX_SPLIT_RATIO = 0.9;

export type DropEdge = 'left' | 'right' | 'top' | 'bottom';

export function leafNode(sessionId: string): PaneNode {
  return { kind: 'leaf', sessionId };
}

export function listLeafSessionIds(node: PaneNode): string[] {
  if (node.kind === 'leaf') return [node.sessionId];
  return [...listLeafSessionIds(node.first), ...listLeafSessionIds(node.second)];
}

export function countLeaves(node: PaneNode): number {
  if (node.kind === 'leaf') return 1;
  return countLeaves(node.first) + countLeaves(node.second);
}

export function containsSession(node: PaneNode, sessionId: string): boolean {
  if (node.kind === 'leaf') return node.sessionId === sessionId;
  return containsSession(node.first, sessionId) || containsSession(node.second, sessionId);
}

export function splitPane(
  node: PaneNode,
  targetSessionId: string,
  newSessionId: string,
  axis: SplitAxis,
  placeFirst = false,
): PaneNode {
  if (countLeaves(node) >= MAX_CARD_PANES) return node;
  if (node.kind === 'leaf') {
    if (node.sessionId !== targetSessionId) return node;
    const added = leafNode(newSessionId);
    return {
      kind: 'split',
      axis,
      ratio: 0.5,
      first: placeFirst ? added : node,
      second: placeFirst ? node : added,
    };
  }
  const nextFirst = splitPane(node.first, targetSessionId, newSessionId, axis, placeFirst);
  if (nextFirst !== node.first) return { ...node, first: nextFirst };
  const nextSecond = splitPane(node.second, targetSessionId, newSessionId, axis, placeFirst);
  if (nextSecond !== node.second) return { ...node, second: nextSecond };
  return node;
}

export function removePane(node: PaneNode, sessionId: string): PaneNode | null {
  if (node.kind === 'leaf') {
    return node.sessionId === sessionId ? null : node;
  }
  const nextFirst = removePane(node.first, sessionId);
  const nextSecond = removePane(node.second, sessionId);
  if (nextFirst === null) return nextSecond;
  if (nextSecond === null) return nextFirst;
  if (nextFirst === node.first && nextSecond === node.second) return node;
  return { ...node, first: nextFirst, second: nextSecond };
}

export function setRatioAtPath(node: PaneNode, path: readonly number[], ratio: number): PaneNode {
  if (!Number.isFinite(ratio)) return node;
  const clamped = Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio));
  if (node.kind === 'leaf') return node;
  if (path.length === 0) {
    return Math.abs(node.ratio - clamped) < 0.001 ? node : { ...node, ratio: clamped };
  }
  const [head, ...rest] = path;
  if (head === 0) {
    const nextFirst = setRatioAtPath(node.first, rest, clamped);
    return nextFirst === node.first ? node : { ...node, first: nextFirst };
  }
  const nextSecond = setRatioAtPath(node.second, rest, clamped);
  return nextSecond === node.second ? node : { ...node, second: nextSecond };
}

export function edgeToSplit(edge: DropEdge): { axis: SplitAxis; placeFirst: boolean } {
  switch (edge) {
    case 'left':
      return { axis: 'horizontal', placeFirst: true };
    case 'right':
      return { axis: 'horizontal', placeFirst: false };
    case 'top':
      return { axis: 'vertical', placeFirst: true };
    case 'bottom':
      return { axis: 'vertical', placeFirst: false };
  }
}

export function movePaneToEdge(
  node: PaneNode,
  sourceSessionId: string,
  targetSessionId: string,
  edge: DropEdge,
): PaneNode {
  if (sourceSessionId === targetSessionId || !containsSession(node, sourceSessionId) || !containsSession(node, targetSessionId)) return node;
  const { axis, placeFirst } = edgeToSplit(edge);
  if (isAlreadyAdjacentSibling(node, sourceSessionId, targetSessionId, axis, placeFirst)) {
    return node;
  }
  const withoutSource = removePane(node, sourceSessionId);
  if (!withoutSource) return node;
  return splitPane(withoutSource, targetSessionId, sourceSessionId, axis, placeFirst);
}

function isAlreadyAdjacentSibling(
  node: PaneNode,
  sourceId: string,
  targetId: string,
  axis: SplitAxis,
  placeFirst: boolean,
): boolean {
  if (node.kind === 'leaf') return false;
  if (node.axis === axis && node.first.kind === 'leaf' && node.second.kind === 'leaf') {
    const firstMatch = placeFirst ? node.first.sessionId === sourceId && node.second.sessionId === targetId
      : node.first.sessionId === targetId && node.second.sessionId === sourceId;
    if (firstMatch) return true;
  }
  return (
    isAlreadyAdjacentSibling(node.first, sourceId, targetId, axis, placeFirst) ||
    isAlreadyAdjacentSibling(node.second, sourceId, targetId, axis, placeFirst)
  );
}

/** Inserts `incoming` subtree adjacent to `targetSessionId` on `edge`; returns null if > MAX_CARD_PANES. */
export function attachTreeAtEdge(
  base: PaneNode,
  targetSessionId: string | null,
  incoming: PaneNode,
  edge: DropEdge = 'right',
): PaneNode | null {
  if (countLeaves(base) + countLeaves(incoming) > MAX_CARD_PANES) return null;
  const { axis, placeFirst } = edgeToSplit(edge);
  if (targetSessionId && !containsSession(base, targetSessionId)) return null;
  if (!targetSessionId) {
    return {
      kind: 'split',
      axis,
      ratio: 0.5,
      first: placeFirst ? incoming : base,
      second: placeFirst ? base : incoming,
    };
  }
  const replaceLeaf = (cur: PaneNode): PaneNode => {
    if (cur.kind === 'leaf') {
      if (cur.sessionId !== targetSessionId) return cur;
      return {
        kind: 'split',
        axis,
        ratio: 0.5,
        first: placeFirst ? incoming : cur,
        second: placeFirst ? cur : incoming,
      };
    }
    const nextFirst = replaceLeaf(cur.first);
    if (nextFirst !== cur.first) return { ...cur, first: nextFirst };
    const nextSecond = replaceLeaf(cur.second);
    if (nextSecond !== cur.second) return { ...cur, second: nextSecond };
    return cur;
  };
  return replaceLeaf(base);
}

/** Recursive subtree minimum size matching Rust `agent_bench/layout.rs::Layout::min_size`. */
export function computeSubtreeMinSize(
  node: PaneNode,
  minW = 280,
  minH = 260,
  sashPx = 5,
): { width: number; height: number } {
  if (node.kind === 'leaf') return { width: minW, height: minH };
  const a = computeSubtreeMinSize(node.first, minW, minH, sashPx);
  const b = computeSubtreeMinSize(node.second, minW, minH, sashPx);
  if (node.axis === 'horizontal') {
    return { width: a.width + b.width + sashPx, height: Math.max(a.height, b.height) };
  }
  return { width: Math.max(a.width, b.width), height: a.height + b.height + sashPx };
}

export function combineTrees(base: PaneNode, incoming: PaneNode, axis: SplitAxis = 'horizontal'): PaneNode {
  const total = countLeaves(base) + countLeaves(incoming);
  if (total <= MAX_CARD_PANES) {
    return { kind: 'split', axis, ratio: 0.5, first: base, second: incoming };
  }
  return base;
}

export interface MinimapRect {
  sessionId: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Projects a binary PaneNode into fractional rectangles inside a miniature frame. */
export function layoutMinimapRects(
  node: PaneNode,
  box = { x: 0, y: 0, w: 1, h: 1 },
  gap = 0.12,
): MinimapRect[] {
  if (node.kind === 'leaf') {
    return [{ sessionId: node.sessionId, ...box }];
  }
  if (node.axis === 'horizontal') {
    const usableW = Math.max(0, box.w - gap);
    const firstW = usableW * node.ratio;
    const secondW = usableW - firstW;
    return [
      ...layoutMinimapRects(node.first, { x: box.x, y: box.y, w: firstW, h: box.h }, gap),
      ...layoutMinimapRects(
        node.second,
        { x: box.x + firstW + gap, y: box.y, w: secondW, h: box.h },
        gap,
      ),
    ];
  }
  const usableH = Math.max(0, box.h - gap);
  const firstH = usableH * node.ratio;
  const secondH = usableH - firstH;
  return [
    ...layoutMinimapRects(node.first, { x: box.x, y: box.y, w: box.w, h: firstH }, gap),
    ...layoutMinimapRects(
      node.second,
      { x: box.x, y: box.y + firstH + gap, w: box.w, h: secondH },
      gap,
    ),
  ];
}
