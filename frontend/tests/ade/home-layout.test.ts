import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GRID_METRICS,
  HOME_SPLIT_MAX,
  HOME_SPLIT_MIN,
  clampHomeSplitRatio,
  resolveFocusStripLayout,
  resolveHomeGridMetrics,
  resolveHomeResponsiveLayout,
} from '@/features/ade/home/homeLayout';

function assertMonotonicForConfig(
  preset: Record<keyof typeof DEFAULT_GRID_METRICS, number>,
  inEndPane: boolean,
  count: number,
) {
  let prev = resolveHomeGridMetrics({ panelWidth: 200, count, inEndPane, stack: false, ...preset });
  for (let w = 201; w <= 2200; w += 1) {
    const cur = resolveHomeGridMetrics({ panelWidth: w, count, inEndPane, stack: false, ...preset });
    if (cur.cols < prev.cols) {
      throw new Error(`column count regressed at w=${w} (inEnd=${inEndPane}, count=${count}): ${prev.cols} -> ${cur.cols}`);
    }
    if (cur.cols === prev.cols && cur.cardWidth + 1e-3 < prev.cardWidth) {
      throw new Error(`card width shrank at w=${w}: ${prev.cardWidth} -> ${cur.cardWidth}`);
    }
    if (Math.abs(cur.inset - prev.inset) > 0.2 || Math.abs(cur.gap - prev.gap) > 0.2) {
      throw new Error(`spacing jumped at w=${w}: inset ${prev.inset}->${cur.inset}, gap ${prev.gap}->${cur.gap}`);
    }
    prev = cur;
  }
}

describe('Home grid layout (Rust OverviewGridMetrics parity — V01)', () => {
  it('keeps columns and card widths monotonic across 200..2200px for base, tight and wide presets', () => {
    const presets = [
      DEFAULT_GRID_METRICS,
      { ...DEFAULT_GRID_METRICS, minWidth: 180, maxWidth: 320, inset: 16, gap: 12 },
      { ...DEFAULT_GRID_METRICS, minWidth: 320, maxWidth: 480, inset: 60, gap: 40 },
    ];
    for (const preset of presets) {
      for (const inEndPane of [false, true]) {
        for (const count of [1, 2, 3, 4, 6, 12]) {
          assertMonotonicForConfig(preset, inEndPane, count);
        }
      }
    }
  });

  it('converges to full canvas metrics, preserves 719/720 boundary, handles stack mode and count=0', () => {
    const full = resolveHomeGridMetrics({ panelWidth: 960, count: 6, inEndPane: true, stack: false });
    expect(full.inset).toBe(DEFAULT_GRID_METRICS.inset);
    expect(full.gap).toBe(DEFAULT_GRID_METRICS.gap);
    expect(full.rowGap).toBe(DEFAULT_GRID_METRICS.spacingOuter);
    expect(full.cols).toBe(3);

    const before = resolveHomeGridMetrics({ panelWidth: 719, count: 6, inEndPane: true, stack: false });
    const at = resolveHomeGridMetrics({ panelWidth: 720, count: 6, inEndPane: true, stack: false });
    expect(at.cols).toBeGreaterThanOrEqual(before.cols);
    expect([before.cols, at.cols]).toEqual([2, 2]);

    const stacked = resolveHomeGridMetrics({ panelWidth: 1200, count: 6, inEndPane: true, stack: true });
    expect(stacked.cols).toBe(1);
    expect(stacked.cardWidth).toBeGreaterThan(DEFAULT_GRID_METRICS.maxWidth);

    const empty = resolveHomeGridMetrics({ panelWidth: 960, count: 0, inEndPane: false, stack: false });
    expect(empty.cols).toBe(0);
    expect(empty.cardWidth).toBe(0);
    expect(Number.isFinite(empty.inset)).toBe(true);
  });
});

describe('Home responsive layout and focus strip (§4.2)', () => {
  it('clamps split ratio to [0.24, 0.72] and falls back from dual -> temporary rail -> single pane cleanly', () => {
    expect(clampHomeSplitRatio(0.1)).toBe(HOME_SPLIT_MIN);
    expect(clampHomeSplitRatio(0.95)).toBe(HOME_SPLIT_MAX);

    // Wide desktop: keeps user sidebar open + dual panes
    const wide = resolveHomeResponsiveLayout({
      viewportWidth: 1440,
      sidebarCollapsed: false,
      sidebarWidth: 280,
      sidebarRailWidth: 61,
      showingChat: true,
      chatMinWidth: 320,
      splitRatio: 0.5,
    });
    expect(wide.mode).toBe('dual');
    expect(wide.effectiveSidebarCollapsed).toBe(false);
    expect(wide.chatWidth).toBeGreaterThanOrEqual(320);
    expect(wide.computersWidth).toBeGreaterThanOrEqual(320);

    // Medium viewport (e.g. 900px with 320px sidebar): temporarily collapses sidebar to 61px rail to preserve dual panes
    const medium = resolveHomeResponsiveLayout({
      viewportWidth: 900,
      sidebarCollapsed: false,
      sidebarWidth: 320,
      sidebarRailWidth: 61,
      showingChat: true,
      chatMinWidth: 320,
      splitRatio: 0.5,
    });
    expect(medium.mode).toBe('dual');
    expect(medium.effectiveSidebarCollapsed).toBe(true);
    expect(medium.overlaySidebar).toBe(false);

    // Narrow viewport (600px): switches to single-pane Chat/Computers toggle
    const narrow = resolveHomeResponsiveLayout({
      viewportWidth: 600,
      sidebarCollapsed: false,
      sidebarWidth: 280,
      sidebarRailWidth: 61,
      showingChat: true,
      chatMinWidth: 320,
      splitRatio: 0.5,
    });
    expect(narrow.mode).toBe('single');
    expect(narrow.effectiveSidebarCollapsed).toBe(true);

    // Multi-pane chat minimum width triggers fallback earlier
    const multiPane = resolveHomeResponsiveLayout({
      viewportWidth: 1024,
      sidebarCollapsed: false,
      sidebarWidth: 280,
      sidebarRailWidth: 61,
      showingChat: true,
      chatMinWidth: 560,
      splitRatio: 0.5,
    });
    expect(multiPane.mode).toBe('dual');
    expect(multiPane.effectiveSidebarCollapsed).toBe(true);
    expect(multiPane.chatWidth).toBeGreaterThanOrEqual(560);
  });

  it('computes focus strip dimensions with room for picture + caption', () => {
    expect(resolveFocusStripLayout(600, 0).totalHeight).toBe(0);
    const strip = resolveFocusStripLayout(500, 3);
    expect(strip.tileWidth).toBeGreaterThanOrEqual(68);
    expect(strip.tileWidth).toBeLessThanOrEqual(104);
    expect(strip.totalHeight).toBeGreaterThan(strip.tileHeight + strip.captionHeight);
  });
});
