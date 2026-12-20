/**
 * Pure geometry and responsive layout rules for ADE Home (All computers).
 *
 * `resolveHomeGridMetrics` is an exact port of Rust `OverviewGridMetrics::resolve`
 * (`desktop/app/src/app/overview/grid.rs` @ 576c0776d / 1c5b3459f) so column count
 * and card width stay strictly monotonic as the panel widens.
 */

export const HOME_SCREEN_ASPECT = 16 / 10;
export const HOME_FLIGHT_MS = 390;
export const HOME_SPLIT_MIN = 0.24;
export const HOME_SPLIT_MAX = 0.72;
export const HOME_SPLIT_DEFAULT = 0.5;
export const HOME_BASE_MIN_CHAT_WIDTH = 320;
export const HOME_BASE_MIN_COMPUTERS_WIDTH = 320;
export const HOME_PEER_DIVIDER_WIDTH = 1;
export const HOME_HEADER_HEIGHT = 40;
export const HOME_MONITOR_PADDING = 16;
export const HOME_MONITOR_BEZEL = 12;
export const HOME_MONITOR_RADIUS = 12;
export const HOME_MONITOR_CONTROLS_HEIGHT = 36;

export const DEFAULT_GRID_METRICS = {
  minWidth: 240,
  maxWidth: 368,
  gap: 32,
  inset: 42,
  spacingOuter: 24,
  spacingPanel: 16,
} as const;

const COMPACT_WIDTH = 460;
const EXPAND_SPAN = 500;

export interface HomeGridMetricsInput {
  panelWidth: number;
  count: number;
  inEndPane: boolean;
  stack: boolean;
  /** Default true when `inEndPane` to match Rust `PEER_DIVIDER_WIDTH`. Set false if container already excludes divider. */
  includeDivider?: boolean;
  minWidth?: number;
  maxWidth?: number;
  gap?: number;
  inset?: number;
  spacingOuter?: number;
  spacingPanel?: number;
}

export interface HomeGridMetrics {
  leftInset: number;
  inset: number;
  gap: number;
  rowGap: number;
  cols: number;
  cardWidth: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function resolveHomeGridMetrics(input: HomeGridMetricsInput): HomeGridMetrics {
  const baseMinW = input.minWidth ?? DEFAULT_GRID_METRICS.minWidth;
  const baseMaxW = input.maxWidth ?? DEFAULT_GRID_METRICS.maxWidth;
  const baseGap = input.gap ?? DEFAULT_GRID_METRICS.gap;
  const baseInset = input.inset ?? DEFAULT_GRID_METRICS.inset;
  const spacingOuter = input.spacingOuter ?? DEFAULT_GRID_METRICS.spacingOuter;
  const spacingPanel = input.spacingPanel ?? DEFAULT_GRID_METRICS.spacingPanel;

  const leftInset = input.inEndPane && input.includeDivider !== false ? HOME_PEER_DIVIDER_WIDTH : 0;
  const t = clamp((input.panelWidth - COMPACT_WIDTH) / EXPAND_SPAN, 0, 1);
  const compactInset = Math.min(spacingOuter, baseInset);
  const compactGap = Math.min(spacingPanel, baseGap);
  const compactRowGap = Math.min(spacingPanel, spacingOuter);
  const compactMinW = clamp(Math.round(baseMinW * 0.82), 160, baseMinW);

  const inset = compactInset + (baseInset - compactInset) * t;
  const gap = compactGap + (baseGap - compactGap) * t;
  const rowGap = compactRowGap + (spacingOuter - compactRowGap) * t;
  const minWidth = compactMinW + (baseMinW - compactMinW) * t;

  if (input.count <= 0) {
    return { leftInset, inset, gap, rowGap, cols: 0, cardWidth: 0 };
  }

  const room = Math.max(1, input.panelWidth - leftInset - inset * 2);
  const cols = input.stack
    ? 1
    : clamp(Math.floor((room + gap) / Math.max(1, minWidth + gap)), 1, Math.max(1, input.count));
  const maxWidth = input.stack ? Math.min(room, baseMaxW * 1.55) : baseMaxW;
  const cardWidth = clamp((room + gap) / cols - gap, 1, Math.max(1, maxWidth));

  return { leftInset, inset, gap, rowGap, cols, cardWidth };
}

export interface HomeResponsiveInput {
  viewportWidth: number;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  sidebarRailWidth: number;
  showingChat: boolean;
  /** Minimum chat width, e.g. `Math.max(320, computeSubtreeMinSize(...).width)`. */
  chatMinWidth: number;
  splitRatio: number | null;
}

export interface HomeResponsiveLayout {
  mode: 'full' | 'dual' | 'single';
  /** Effective collapsed state for this frame; does NOT overwrite user preference. */
  effectiveSidebarCollapsed: boolean;
  /** True when the viewport is too narrow even for the 61px rail beside content. */
  overlaySidebar: boolean;
  chatWidth: number;
  computersWidth: number;
  /** Available width right of the sidebar (or full viewport in overlay mode). */
  workspaceWidth: number;
}

export function clampHomeSplitRatio(ratio: number): number {
  return clamp(ratio, HOME_SPLIT_MIN, HOME_SPLIT_MAX);
}

export function resolveHomeResponsiveLayout(input: HomeResponsiveInput): HomeResponsiveLayout {
  const {
    viewportWidth,
    sidebarCollapsed,
    sidebarWidth,
    sidebarRailWidth,
    showingChat,
    splitRatio,
  } = input;
  const chatMin = Math.max(HOME_BASE_MIN_CHAT_WIDTH, input.chatMinWidth);
  const compMin = HOME_BASE_MIN_COMPUTERS_WIDTH;
  const preferredSidebar = sidebarCollapsed ? sidebarRailWidth : sidebarWidth;

  if (!showingChat) {
    if (viewportWidth - preferredSidebar >= compMin) {
      const workspaceWidth = Math.max(0, viewportWidth - preferredSidebar);
      return {
        mode: 'full',
        effectiveSidebarCollapsed: sidebarCollapsed,
        overlaySidebar: false,
        chatWidth: 0,
        computersWidth: workspaceWidth,
        workspaceWidth,
      };
    }
    if (viewportWidth - sidebarRailWidth >= compMin) {
      const workspaceWidth = Math.max(0, viewportWidth - sidebarRailWidth);
      return {
        mode: 'full',
        effectiveSidebarCollapsed: true,
        overlaySidebar: false,
        chatWidth: 0,
        computersWidth: workspaceWidth,
        workspaceWidth,
      };
    }
    const workspaceWidth = Math.max(0, viewportWidth);
    return {
      mode: 'full',
      effectiveSidebarCollapsed: true,
      overlaySidebar: true,
      chatWidth: 0,
      computersWidth: workspaceWidth,
      workspaceWidth,
    };
  }

  const dualNeeded = chatMin + compMin + HOME_PEER_DIVIDER_WIDTH;
  if (viewportWidth - preferredSidebar >= dualNeeded) {
    const workspaceWidth = Math.max(1, viewportWidth - preferredSidebar);
    const { chatWidth, computersWidth } = splitHomeWidths(workspaceWidth, chatMin, compMin, splitRatio);
    return {
      mode: 'dual',
      effectiveSidebarCollapsed: sidebarCollapsed,
      overlaySidebar: false,
      chatWidth,
      computersWidth,
      workspaceWidth,
    };
  }

  if (viewportWidth - sidebarRailWidth >= dualNeeded) {
    const workspaceWidth = Math.max(1, viewportWidth - sidebarRailWidth);
    const { chatWidth, computersWidth } = splitHomeWidths(workspaceWidth, chatMin, compMin, splitRatio);
    return {
      mode: 'dual',
      effectiveSidebarCollapsed: true,
      overlaySidebar: false,
      chatWidth,
      computersWidth,
      workspaceWidth,
    };
  }

  // Narrow viewport: single-pane switch between Chat and Computers.
  const overlaySidebar = viewportWidth < 520;
  const workspaceWidth = Math.max(0, overlaySidebar ? viewportWidth : viewportWidth - sidebarRailWidth);
  return {
    mode: 'single',
    effectiveSidebarCollapsed: true,
    overlaySidebar,
    chatWidth: workspaceWidth,
    computersWidth: workspaceWidth,
    workspaceWidth,
  };
}

function splitHomeWidths(
  workspaceWidth: number,
  chatMin: number,
  compMin: number,
  splitRatio: number | null,
): { chatWidth: number; computersWidth: number } {
  const avail = Math.max(1, workspaceWidth - HOME_PEER_DIVIDER_WIDTH);
  if (avail <= chatMin + compMin) {
    const computersWidth = Math.round(avail * 0.5);
    return { chatWidth: Math.max(0, avail - computersWidth), computersWidth };
  }
  const ratio = clampHomeSplitRatio(splitRatio ?? HOME_SPLIT_DEFAULT);
  const maxRight = Math.max(compMin, avail - chatMin);
  const computersWidth = clamp(Math.round(avail * ratio), compMin, maxRight);
  return { chatWidth: Math.max(0, avail - computersWidth), computersWidth };
}

export interface FocusStripLayout {
  tileWidth: number;
  tileHeight: number;
  captionHeight: number;
  gap: number;
  paddingY: number;
  totalHeight: number;
}

/** Exact port of Rust `screen_strip` height calculation so captions never clip inside overflow scroll. */
export function resolveFocusStripLayout(availableWidth: number, otherCount: number): FocusStripLayout {
  if (otherCount <= 0) {
    return { tileWidth: 0, tileHeight: 0, captionHeight: 0, gap: 0, paddingY: 0, totalHeight: 0 };
  }
  const gap = 10;
  const gaps = gap * Math.max(0, otherCount - 1);
  const tileWidth = clamp((availableWidth - gaps) / otherCount, 68, 104);
  const tileHeight = Math.round(tileWidth / HOME_SCREEN_ASPECT);
  const captionHeight = 18;
  const labelGap = 4;
  const paddingY = 6;
  const totalHeight = tileHeight + labelGap + captionHeight + paddingY * 2;
  return { tileWidth, tileHeight, captionHeight, gap, paddingY, totalHeight };
}
