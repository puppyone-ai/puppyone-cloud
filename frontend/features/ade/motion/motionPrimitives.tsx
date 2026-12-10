'use client';

import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
  type TransitionEvent as ReactTransitionEvent,
} from 'react';

/** Exact Rust `ui/motion.rs` & Qubits `explorerMotionAnimation.ts` constants. */
export const DISCLOSURE_DURATION_MS = 220;
export const DISCLOSURE_RAMP_FRACTION = 0.22;
export const PANE_MOTION_DURATION_MS = 360;
export const SCREEN_MOTION_DURATION_MS = 420;
const FRAME_MAX_STEP_MS = 33;

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * Symmetric, jerk-limited trapezoidal velocity profile (exact Rust `ui/motion.rs`
 * `disclosure_progress` / Qubits `getExplorerMotionProgress`):
 * smooth acceleration over `[0, 0.22]`, constant-speed middle plateau, then
 * mirrored deceleration over `[0.78, 1.0]`.
 */
export function disclosureProgress(timeFraction: number): number {
  const time = clamp01(timeFraction);
  const ramp = DISCLOSURE_RAMP_FRACTION;
  const plateauVelocity = 1 / (1 - ramp);

  if (time < ramp) {
    const p = time / ramp;
    return ramp * plateauVelocity * (p * p * p - 0.5 * p * p * p * p);
  }
  if (time > 1 - ramp) {
    return 1 - disclosureProgress(1 - time);
  }
  const accelDistance = ramp * plateauVelocity * 0.5;
  return accelDistance + (time - ramp) * plateauVelocity;
}

/** React hook observing `prefers-reduced-motion: reduce`. */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setReduced(media.matches);
    sync();
    media.addEventListener?.('change', sync);
    return () => media.removeEventListener?.('change', sync);
  }, []);

  return reduced;
}

export type CollapsiblePanePhase = 'expanded' | 'collapsing' | 'collapsed' | 'expanding' | 'resizing';

export interface CollapsiblePaneFrameProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  side: 'left' | 'right';
  open: boolean;
  /** Expanded content width in pixels; inner content plane stays fixed at this width so nothing reflows. */
  width: number;
  /** True while user is actively dragging the resize gutter (disables 360ms transition). */
  resizing?: boolean;
  /** Optional ref attached to the outer frame element (used for 60fps direct resize drag). */
  frameRef?: React.Ref<HTMLDivElement>;
  /** Optional resize gutter placed directly inside the frame beside the clipped viewport. */
  resizeHandle?: ReactNode;
  /** Keeps the gutter mounted while its drag previews a collapse (it holds the pointer capture). */
  keepResizeHandle?: boolean;
  /**
   * What the collapsed pane keeps on screen, at `collapsedWidth` (the web
   * sidebar's rail). The frame then closes to that width instead of 0, the
   * full content fades out and this layer fades in.
   */
  collapsedContent?: ReactNode;
  collapsedWidth?: number;
  children: ReactNode;
}

interface PaneTransitionSnapshot {
  settledOpen: boolean;
  targetOpen: boolean;
  transitioning: boolean;
  revision: number;
}

const FRAME_TRANSITION_PROPS = new Set(['width', 'min-width', 'flex-basis']);

function readTransitionDurationMs(el: HTMLElement | null): number {
  if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return 0;
  }
  const raw = window.getComputedStyle(el).transitionDuration;
  if (!raw) return 0;
  let maxMs = 0;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed.endsWith('ms')) {
      maxMs = Math.max(maxMs, Number.parseFloat(trimmed) || 0);
    } else if (trimmed.endsWith('s')) {
      maxMs = Math.max(maxMs, (Number.parseFloat(trimmed) || 0) * 1000);
    }
  }
  return maxMs;
}

function paneFramePhase(resizing: boolean, snapshot: PaneTransitionSnapshot): CollapsiblePanePhase {
  if (resizing) return 'resizing';
  if (snapshot.transitioning) return snapshot.targetOpen ? 'expanding' : 'collapsing';
  return snapshot.settledOpen ? 'expanded' : 'collapsed';
}

/** The frame's width variables; `collapsedWidth` is 0 unless the pane keeps a rail. */
function paneFrameStyle(
  style: CSSProperties | undefined,
  open: boolean,
  width: number,
  collapsedWidth: number,
): CSSProperties {
  return {
    ...style,
    ['--ade-pane-frame-width' as string]: `${open ? width : collapsedWidth}px`,
    ['--ade-pane-content-width' as string]: `${width}px`,
    ...(collapsedWidth > 0 ? { ['--ade-pane-collapsed-width' as string]: `${collapsedWidth}px` } : {}),
  };
}

/** The rail a collapsed pane keeps: mounted while collapsed and while either way animates. */
function CollapsedPaneLayer({
  open,
  transitioning,
  children,
}: {
  open: boolean;
  transitioning: boolean;
  children: ReactNode;
}) {
  if (open && !transitioning) return null;
  return (
    <div
      className="ade-collapsible-collapsed"
      data-visible={open ? 'false' : 'true'}
      aria-hidden={open ? true : undefined}
    >
      {children}
    </div>
  );
}

function assignRef<T>(ref: React.Ref<T> | undefined, value: T | null): void {
  if (typeof ref === 'function') ref(value);
  else if (ref && 'current' in ref) (ref as React.MutableRefObject<T | null>).current = value;
}

/**
 * 1:1 port of Rust `app/panes/motion.rs` & Qubits `CollapsiblePaneFrame.tsx`:
 * - Outer frame animates width (`0 <-> width`) over `360ms cubic-bezier(0.42, 0, 0.58, 1)`
 * - Viewport clips (`overflow: hidden; overflow: clip`)
 * - Inner Content Plane stays fixed at `width` pinned to the outer edge (`left: 0` or `right: 0`)
 *   so rows, labels, and scroll geometry NEVER reflow during motion
 * - Closing content stays mounted and painted until motion settles, and mid-flight toggles reverse smoothly
 * - Direct sash drags (`resizing=true`) and `prefers-reduced-motion` apply width immediately with zero lag
 */
export function CollapsiblePaneFrame({
  side,
  open,
  width,
  resizing = false,
  frameRef,
  resizeHandle,
  keepResizeHandle = false,
  collapsedContent,
  collapsedWidth = 0,
  className,
  style,
  children,
  onTransitionEnd,
  ...rest
}: CollapsiblePaneFrameProps) {
  const reducedMotion = usePrefersReducedMotion();
  const localFrameRef = useRef<HTMLDivElement | null>(null);
  const [snapshot, setSnapshot] = useState<PaneTransitionSnapshot>(() => ({
    settledOpen: open,
    targetOpen: open,
    transitioning: false,
    revision: 0,
  }));

  if (snapshot.targetOpen !== open) {
    setSnapshot(
      reducedMotion
        ? {
            settledOpen: open,
            targetOpen: open,
            transitioning: false,
            revision: snapshot.revision + 1,
          }
        : {
            settledOpen: snapshot.settledOpen,
            targetOpen: open,
            transitioning: true,
            revision: snapshot.revision + 1,
          },
    );
  }

  const settle = useCallback(() => {
    setSnapshot(curr =>
      curr.transitioning
        ? { ...curr, settledOpen: curr.targetOpen, transitioning: false }
        : curr,
    );
  }, []);

  useEffect(() => {
    if (!snapshot.transitioning) return undefined;
    const durationMs = readTransitionDurationMs(localFrameRef.current);
    const waitMs = durationMs > 0 ? durationMs + 50 : PANE_MOTION_DURATION_MS + 60;
    const timer = window.setTimeout(settle, waitMs);
    return () => window.clearTimeout(timer);
  }, [settle, snapshot.revision, snapshot.transitioning]);

  const handleTransitionEnd = (event: ReactTransitionEvent<HTMLDivElement>) => {
    onTransitionEnd?.(event);
    if (event.target !== event.currentTarget || !FRAME_TRANSITION_PROPS.has(event.propertyName)) {
      return;
    }
    settle();
  };

  const phase = paneFramePhase(resizing, snapshot);
  const contentMounted = open || snapshot.transitioning || resizing || keepResizeHandle;
  const hasCollapsedLayer = collapsedContent !== undefined && collapsedWidth > 0;
  const mergedStyle = paneFrameStyle(style, open, width, hasCollapsedLayer ? collapsedWidth : 0);

  const setRefs = useCallback(
    (el: HTMLDivElement | null) => {
      localFrameRef.current = el;
      assignRef(frameRef, el);
    },
    [frameRef],
  );

  return (
    <div
      {...rest}
      ref={setRefs}
      className={className ? `ade-collapsible-frame ${className}` : 'ade-collapsible-frame'}
      data-pane-side={side}
      data-pane-open={open ? 'true' : 'false'}
      data-pane-phase={phase}
      data-pane-resizing={resizing ? 'true' : 'false'}
      data-pane-collapsed-layer={hasCollapsedLayer ? 'true' : undefined}
      style={mergedStyle}
      onTransitionEnd={handleTransitionEnd}
    >
      <div className="ade-collapsible-viewport">
        {contentMounted && (
          <div
            className="ade-collapsible-content"
            aria-hidden={!open ? true : undefined}
          >
            {children}
          </div>
        )}
      </div>
      {hasCollapsedLayer && (
        <CollapsedPaneLayer open={open} transitioning={snapshot.transitioning}>
          {collapsedContent}
        </CollapsedPaneLayer>
      )}
      {(open || keepResizeHandle) && resizeHandle}
    </div>
  );
}

const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export interface DisclosureRevealProps {
  open: boolean;
  /** When true (e.g. active sidebar search), snap without animating so filtered rows appear immediately. */
  suspendAnimation?: boolean;
  className?: string;
  contentClassName?: string;
  children: ReactNode;
}

/**
 * 1:1 port of Rust `ui/disclosure.rs` + `agent_sidebar/motion.rs` + `explorer/motion.rs`:
 * - Single-tree measured-height clip container keeping inner child at full 100% width (zero reflow)
 * - `220ms` symmetric jerk-limited trapezoid (`disclosureProgress`)
 * - Smooth top-to-bottom reveal on open & bottom-to-top inert retract on close
 * - Mid-flight reversals resume smoothly from current on-screen height with duration scaled by span
 * - Never animates on initial mount / hydration
 */
export function DisclosureReveal({
  open,
  suspendAnimation = false,
  className,
  contentClassName,
  children,
}: DisclosureRevealProps) {
  const reducedMotion = usePrefersReducedMotion();
  const skipMotion = suspendAnimation || reducedMotion;
  const [rendered, setRendered] = useState(open);
  const [animating, setAnimating] = useState(false);

  const clipRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const prevOpenRef = useRef(open);
  const progressRef = useRef(open ? 1 : 0);
  const rafRef = useRef(0);

  if (open && !rendered) {
    setRendered(true);
  }

  useIsoLayoutEffect(() => {
    const prevOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (prevOpen === open) return;

    if (rafRef.current) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }

    const clipEl = clipRef.current;
    const innerEl = innerRef.current;

    if (skipMotion || !clipEl || !innerEl || typeof window.requestAnimationFrame !== 'function') {
      progressRef.current = open ? 1 : 0;
      if (clipEl) {
        clipEl.style.height = open ? 'auto' : '0px';
        clipEl.style.opacity = open ? '1' : '0';
      }
      setAnimating(false);
      setRendered(open);
      return;
    }

    const measuredHeight = innerEl.scrollHeight || innerEl.getBoundingClientRect().height;
    if (measuredHeight <= 0.5) {
      progressRef.current = open ? 1 : 0;
      clipEl.style.height = open ? 'auto' : '0px';
      clipEl.style.opacity = open ? '1' : '0';
      setAnimating(false);
      setRendered(open);
      return;
    }

    const fromProgress = progressRef.current;
    const toProgress = open ? 1 : 0;
    const span = Math.abs(toProgress - fromProgress);
    const durationMs = Math.max(1, DISCLOSURE_DURATION_MS * Math.max(0.15, span));

    setAnimating(true);
    clipEl.style.height = `${(measuredHeight * fromProgress).toFixed(2)}px`;
    clipEl.style.opacity = `${(0.35 + 0.65 * fromProgress).toFixed(3)}`;

    let elapsedMs = 0;
    let lastTs = performance.now();

    const step = (now: number) => {
      const dt = Math.min(FRAME_MAX_STEP_MS, Math.max(0, now - lastTs));
      lastTs = now;
      elapsedMs = Math.min(durationMs, elapsedMs + dt);
      const t = elapsedMs / durationMs;
      const eased = disclosureProgress(t);
      const current = fromProgress + (toProgress - fromProgress) * eased;
      progressRef.current = current;

      const liveHeight = innerEl.scrollHeight || measuredHeight;
      clipEl.style.height = `${(liveHeight * current).toFixed(2)}px`;
      clipEl.style.opacity = `${(0.35 + 0.65 * current).toFixed(3)}`;

      if (t < 1) {
        rafRef.current = window.requestAnimationFrame(step);
        return;
      }

      rafRef.current = 0;
      progressRef.current = toProgress;
      clipEl.style.height = open ? 'auto' : '0px';
      clipEl.style.opacity = open ? '1' : '0';
      setAnimating(false);
      if (!open) setRendered(false);
    };

    rafRef.current = window.requestAnimationFrame(step);

    return () => {
      if (rafRef.current) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, [open, skipMotion]);

  if (!rendered) return null;

  return (
    <div
      ref={clipRef}
      className={className ? `ade-disclosure-clip ${className}` : 'ade-disclosure-clip'}
      data-open={open ? 'true' : 'false'}
      data-animating={animating ? 'true' : 'false'}
      aria-hidden={!open ? true : undefined}
    >
      <div
        ref={innerRef}
        className={contentClassName ? `ade-disclosure-inner ${contentClassName}` : 'ade-disclosure-inner'}
      >
        {children}
      </div>
    </div>
  );
}
