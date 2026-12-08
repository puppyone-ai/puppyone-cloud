'use client';

/**
 * The one menu of the ADE, after Desktop's `DesktopMenu` +
 * `useDesktopSidebarMenuInteraction` + `walkDesktopMenu`:
 *
 * - `AdeMenu` is the surface: `role="menu"`, arrow keys / Home / End walk
 *   its enabled items and wrap.
 * - `useAdeMenuDismiss` is the lifecycle: the first item takes focus, a press
 *   outside or Escape dismisses (Escape hands focus back to the launcher), and
 *   so does scrolling or resizing what a floating menu was placed against.
 * - `AdeFloatingMenu` places a menu at a point (a row's ⋯, a right click),
 *   measured after layout and kept inside the window.
 *
 * A launcher marked `data-ade-menu-trigger` hands over instead of dismissing:
 * its own click replaces or toggles the menu, so the press never closes and
 * reopens it.
 */
import React, {
  forwardRef,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
} from 'react';
import { isComposingKey } from '../keys';

const VIEWPORT_MARGIN = 12;
const MENU_TRIGGER_ATTRIBUTE = 'data-ade-menu-trigger';
/** Spread on a ⋯ button: its click toggles the menu instead of the press dismissing it. */
export const menuTriggerProps = { [MENU_TRIGGER_ATTRIBUTE]: 'true' } as const;
/** Any kind of menu row (plain, radio, checkbox) that can act. */
const ITEM_SELECTOR = '[role^="menuitem"]:not(:disabled)';

function menuItems(menu: HTMLElement | null): HTMLElement[] {
  if (!menu) return [];
  // Only this menu's rows; a nested submenu walks its own.
  return [...menu.querySelectorAll<HTMLElement>(ITEM_SELECTOR)].filter(
    item => item.closest('[role="menu"]') === menu,
  );
}

/** The arrows walk a menu's items and wrap around; Home and End reach its ends. */
export function walkAdeMenu(event: React.KeyboardEvent<HTMLElement>) {
  const menu = event.currentTarget;
  const items = menuItems(menu);
  if (items.length === 0) return;
  const last = items.length - 1;
  const current = items.indexOf(document.activeElement as HTMLElement);
  const target = {
    ArrowDown: current === last ? 0 : current + 1,
    ArrowUp: current <= 0 ? last : current - 1,
    Home: 0,
    End: last,
  }[event.key];
  if (target === undefined) return;
  event.preventDefault();
  items[target]?.focus();
}

export function useAdeMenuDismiss({
  rootRef,
  open,
  onDismiss,
  autoFocus = true,
  initialFocus,
  dismissOnScroll = false,
}: {
  /** The menu, or the wrapper holding both a dropdown and its launcher. */
  rootRef: RefObject<HTMLElement | null>;
  open: boolean;
  onDismiss: () => void;
  autoFocus?: boolean;
  /**
   * For a popover that is a form: the field to focus instead of a first item.
   * Focus it here rather than with `autoFocus`, which would move focus before
   * the launcher is read.
   */
  initialFocus?: RefObject<HTMLElement | null>;
  /** For menus placed against the page: a scroll outside makes the place stale. */
  dismissOnScroll?: boolean;
}) {
  const dismissRef = useRef(onDismiss);
  useLayoutEffect(() => {
    dismissRef.current = onDismiss;
  }, [onDismiss]);

  // Whoever had focus when the menu opened gets it back on Escape. Read before
  // the first item takes focus.
  const launcherRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!open) {
      launcherRef.current = null;
      return;
    }
    const root = rootRef.current;
    const menu = root?.matches('[role="menu"]') ? root : root?.querySelector<HTMLElement>('[role="menu"]');
    // A dropdown's root also holds its launcher, so look inside the menu; a
    // popover without one (a form that focuses its own field) is all surface.
    const surface = menu ?? root;
    const active = document.activeElement;
    // A re-run (Strict Mode mounts twice) finds focus already inside the surface.
    if (active instanceof HTMLElement && !surface?.contains(active)) launcherRef.current = active;
    if (initialFocus) initialFocus.current?.focus({ preventScroll: true });
    else if (autoFocus) menuItems(menu ?? null)[0]?.focus({ preventScroll: true });
  }, [autoFocus, initialFocus, open, rootRef]);

  useEffect(() => {
    if (!open) return;
    const inside = (target: EventTarget | null) => target instanceof Node && Boolean(rootRef.current?.contains(target));
    const onPointerDown = (event: PointerEvent) => {
      if (inside(event.target)) return;
      if (event.button === 0 && event.target instanceof Element) {
        const trigger = event.target.closest(`[${MENU_TRIGGER_ATTRIBUTE}="true"]`);
        if (trigger && !(trigger as HTMLButtonElement).disabled) return;
      }
      dismissRef.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isComposingKey(event) || event.defaultPrevented) return;
      dismissRef.current();
      const launcher = launcherRef.current;
      if (launcher?.isConnected) launcher.focus({ preventScroll: true });
    };
    const onViewportChange = (event: Event) => {
      if (event.type === 'scroll' && inside(event.target)) return;
      dismissRef.current();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onViewportChange);
    if (dismissOnScroll) window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [dismissOnScroll, open, rootRef]);
}

export type AdeMenuProps = HTMLAttributes<HTMLDivElement> & { label?: string };

export const AdeMenu = forwardRef<HTMLDivElement, AdeMenuProps>(function AdeMenu(
  { label, className, onKeyDown, children, ...rest },
  ref,
) {
  return (
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      className={className ? `ade-popover-menu ${className}` : 'ade-popover-menu'}
      onKeyDown={event => {
        onKeyDown?.(event);
        if (!event.defaultPrevented) walkAdeMenu(event);
      }}
      onContextMenu={event => event.preventDefault()}
      {...rest}
    >
      {children}
    </div>
  );
});

/** Keeps a box of `size` at `point` inside the window. */
export function placeInViewport(
  point: Readonly<{ x: number; y: number }>,
  size: Readonly<{ width: number; height: number }>,
  viewport: Readonly<{ width: number; height: number }>,
) {
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewport.width - size.width - VIEWPORT_MARGIN);
  const maxTop = Math.max(VIEWPORT_MARGIN, viewport.height - size.height - VIEWPORT_MARGIN);
  return {
    left: Math.min(Math.max(point.x, VIEWPORT_MARGIN), maxLeft),
    top: Math.min(Math.max(point.y, VIEWPORT_MARGIN), maxTop),
  };
}

export function AdeFloatingMenu({
  x,
  y,
  label,
  className,
  onDismiss,
  children,
}: {
  x: number;
  y: number;
  label?: string;
  className?: string;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    // Layout size: the menu's scale-in transform would shrink a bounding rect.
    const size = { width: menu.offsetWidth, height: menu.offsetHeight };
    setPlace(placeInViewport({ x, y }, size, { width: window.innerWidth, height: window.innerHeight }));
  }, [x, y]);
  useAdeMenuDismiss({ rootRef: ref, open: true, onDismiss, dismissOnScroll: true });
  return (
    <AdeMenu
      ref={ref}
      label={label}
      className={className ? `ade-floating-menu ${className}` : 'ade-floating-menu'}
      // Measured before paint, at the window's corner so the window edge cannot
      // wrap it narrower than it is. Transparent rather than hidden for that one
      // pass: a hidden menu cannot take focus, so its first item would never get it.
      style={place ?? { left: 0, top: 0, opacity: 0 }}
    >
      {children}
    </AdeMenu>
  );
}
