import React from 'react';
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveryBanner } from '@/features/ade/livery/LiveryBanner';
import {
  LIVERY_CANVAS_WIDTH,
  NearestTwoGrid,
  liveryAnchor,
  liveryPictureKey,
} from '@/features/ade/livery/liveryEngine';

/** Brute force: what crackle computed before the grid. */
function bruteGap(pts: ReadonlyArray<readonly [number, number]>, x: number, y: number) {
  let d1 = 1e9;
  let d2 = 1e9;
  for (const [px, py] of pts) {
    const d = (px - x) ** 2 + (py - y) ** 2;
    if (d < d1) {
      d2 = d1;
      d1 = d;
    } else if (d < d2) {
      d2 = d;
    }
  }
  return Math.sqrt(d2) - Math.sqrt(d1);
}

/** A 2D context that paints nothing and counts what a banner does. */
function fakeContext(counts: { pictures: number; pastes: number }) {
  const gradient = { addColorStop() {} };
  return new Proxy(
    {},
    {
      get(_, name) {
        if (name === 'createImageData') {
          return (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
        }
        if (name === 'putImageData') return () => (counts.pictures += 1);
        if (name === 'drawImage') return () => (counts.pastes += 1);
        if (name === 'createLinearGradient' || name === 'createRadialGradient') return () => gradient;
        return () => {};
      },
      set: () => true,
    },
  );
}

describe('a livery is one picture, pasted', () => {
  let counts: { pictures: number; pastes: number };
  let resize: (() => void) | null;
  let box: { width: number; height: number };

  beforeEach(() => {
    counts = { pictures: 0, pastes: 0 };
    resize = null;
    box = { width: 480, height: 48 };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () => fakeContext(counts) as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => ({ ...box, top: 0, left: 0, right: box.width, bottom: box.height, x: 0, y: 0 }) as DOMRect,
    );
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('dragging a pane through 60 widths paints nothing again', () => {
    const { container } = render(React.createElement(LiveryBanner, { family: 'crackle', seed: 7, edgeScrim: true }));
    expect(counts).toEqual({ pictures: 1, pastes: 1 });

    for (let step = 0; step < 60; step += 1) {
      box = { width: 320 + step * 7, height: 48 };
      act(() => resize?.());
    }
    expect(counts).toEqual({ pictures: 1, pastes: 1 });

    const canvas = container.querySelector('canvas')!;
    expect(canvas.width).toBe(LIVERY_CANVAS_WIDTH * 2);
    expect(canvas.style.width).toBe(`${LIVERY_CANVAS_WIDTH}px`);
    expect(canvas.style.left).toBe('50%');
  });

  it('a second banner of the same livery and height reuses the picture', () => {
    render(React.createElement(LiveryBanner, { family: 'crackle', seed: 7 }));
    expect(counts).toEqual({ pictures: 0, pastes: 1 });
  });

  it('a new height or new live data paints once more', () => {
    const view = render(React.createElement(LiveryBanner, { family: 'topo', seed: 11 }));
    expect(counts.pictures).toBe(1);
    box = { width: 480, height: 36 };
    act(() => resize?.());
    expect(counts.pictures).toBe(2);

    const busy = [0.2, 0.9, 0.4];
    view.rerender(React.createElement(LiveryBanner, { family: 'signal', seed: 11, activityBuckets: busy }));
    expect(view.container.querySelector('canvas')?.style.right).toBe('0px');
    const before = counts.pastes;
    view.rerender(React.createElement(LiveryBanner, { family: 'signal', seed: 11, activityBuckets: [...busy] }));
    expect(counts.pastes).toBe(before);
  });

  it('the picture never depends on the width', () => {
    const key = (height: number) => liveryPictureKey({ family: 'stars', seed: 3, height });
    expect(key(48)).toBe(key(48.2));
    expect(key(48)).not.toBe(key(36));
    expect(liveryAnchor('signal')).toBe('end');
    expect(liveryAnchor('crackle')).toBe('center');
  });
});

describe('crackle looks its cracks up in a grid', () => {
  it('finds the same two nearest points as checking every point', () => {
    let s = 12345;
    const rand = () => {
      s = (s * 1103515245 + 12345) % 2147483648;
      return s / 2147483648;
    };
    for (const [W, H, count] of [
      [960, 48, 66],
      [960, 48, 419],
      [28, 14, 10],
      [300, 24, 4],
    ] as const) {
      const pts = Array.from({ length: count }, () => [rand() * W, rand() * H] as const);
      const grid = new NearestTwoGrid(pts, W, H);
      for (let i = 0; i < 4000; i += 1) {
        // Warped pixels land up to 3.5 px outside the picture.
        const x = rand() * (W + 8) - 4;
        const y = rand() * (H + 8) - 4;
        expect(grid.gap(x, y)).toBe(bruteGap(pts, x, y));
      }
    }
  });
});
