'use client';

/**
 * A menu row that opens a nested menu. Hover or click opens it (a click never
 * closes what hover just opened), and it opens toward the side with room.
 * From the keyboard, → / Enter / Space open it on its first row, ← closes it
 * back onto this row.
 */
import React, { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { AdeMenu } from './AdeMenu';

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
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusFirst = useRef(false);

  useLayoutEffect(() => {
    if (!open || !anchorRef.current) return;
    const anchor = anchorRef.current.getBoundingClientRect();
    setSide(anchor.right + SUBMENU_WIDTH > window.innerWidth - WINDOW_MARGIN ? 'left' : 'right');
    if (focusFirst.current) {
      focusFirst.current = false;
      menuRef.current?.querySelector<HTMLElement>('.ade-menu-item:not(:disabled)')?.focus();
    }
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
        ref={triggerRef}
        className="ade-menu-item"
        onClick={() => setOpen(true)}
        onKeyDown={event => {
          if (event.key === 'ArrowRight' || event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            focusFirst.current = true;
            setOpen(true);
          }
        }}
      >
        {icon}
        <span className="ade-menu-item-label">{label}</span>
        <ChevronRight size={13} strokeWidth={1.8} style={{ color: 'var(--po-text-subtle)' }} />
      </button>
      {open && (
        <AdeMenu
          ref={menuRef}
          className="ade-submenu-popover"
          label={label}
          data-side={side}
          onKeyDown={event => {
            if (event.key !== 'ArrowLeft') return;
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
            triggerRef.current?.focus();
          }}
        >
          {children}
        </AdeMenu>
      )}
    </div>
  );
}
