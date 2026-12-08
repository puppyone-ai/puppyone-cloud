'use client';

/**
 * A menu row that opens a nested menu. Hover or click opens it (a click never
 * closes what hover just opened), and it opens toward the side with room.
 */
import React, { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

const SUBMENU_WIDTH = 180;
const WINDOW_MARGIN = 8;

export function AdeSubmenu({
  icon,
  label,
  children,
}: {
  icon: ReactNode;
  label: string;
  /** The nested menu's rows. */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [side, setSide] = useState<'right' | 'left'>('right');
  const anchorRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || !anchorRef.current) return;
    const anchor = anchorRef.current.getBoundingClientRect();
    setSide(anchor.right + SUBMENU_WIDTH > window.innerWidth - WINDOW_MARGIN ? 'left' : 'right');
  }, [open]);

  return (
    <div
      ref={anchorRef}
      className="ade-submenu-anchor"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        className="ade-menu-item"
        onClick={() => setOpen(true)}
        onKeyDown={event => {
          if (event.key === 'ArrowRight' || event.key === 'Enter' || event.key === ' ')
            setOpen(true);
          if (event.key === 'ArrowLeft' || event.key === 'Escape') setOpen(false);
        }}
      >
        {icon}
        <span className="ade-menu-item-label">{label}</span>
        <ChevronRight size={13} strokeWidth={1.8} style={{ color: 'var(--po-text-subtle)' }} />
      </button>
      {open && (
        <div className="ade-popover-menu ade-submenu-popover" role="menu" data-side={side}>
          {children}
        </div>
      )}
    </div>
  );
}
