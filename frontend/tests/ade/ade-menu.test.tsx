import React, { useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  AdeFloatingMenu,
  AdeMenu,
  menuTriggerProps,
  placeInViewport,
  useAdeMenuDismiss,
} from '@/features/ade/menu/AdeMenu';
import { toggleMenu } from '@/features/ade/sidebar/sidebarHelpers';

function Item({ label, disabled }: { label: string; disabled?: boolean }) {
  return (
    <button type="button" role="menuitem" className="ade-menu-item" disabled={disabled}>
      {label}
    </button>
  );
}

function Dropdown({ onDismiss }: { onDismiss?: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useAdeMenuDismiss({
    rootRef: ref,
    open,
    onDismiss: () => {
      onDismiss?.();
      setOpen(false);
    },
  });
  return (
    <div>
      <div ref={ref}>
        <button type="button" onClick={() => setOpen(o => !o)}>
          launcher
        </button>
        {open && (
          <AdeMenu label="Actions">
            <Item label="One" />
            <Item label="Two" disabled />
            <Item label="Three" />
          </AdeMenu>
        )}
      </div>
      <button type="button">outside</button>
    </div>
  );
}

describe('AdeMenu', () => {
  it('keeps a menu inside the window', () => {
    const viewport = { width: 1000, height: 700 };
    expect(placeInViewport({ x: 980, y: 690 }, { width: 200, height: 300 }, viewport)).toEqual({
      left: 788,
      top: 388,
    });
    expect(placeInViewport({ x: 4, y: 4 }, { width: 200, height: 300 }, viewport)).toEqual({ left: 12, top: 12 });
  });

  it('focuses the first item, walks enabled items with wrap, and dismisses on Escape', () => {
    const onDismiss = vi.fn();
    // Strict Mode runs the open effects twice; the launcher must survive that.
    render(
      <React.StrictMode>
        <Dropdown onDismiss={onDismiss} />
      </React.StrictMode>,
    );
    const launcher = screen.getByText('launcher');
    launcher.focus();
    fireEvent.click(launcher);
    const menu = screen.getByRole('menu', { name: 'Actions' });
    expect(document.activeElement).toBe(screen.getByText('One'));
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByText('Three'));
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByText('One'));
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(screen.getByText('Three'));

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
    // Escape hands focus back to whoever opened the menu.
    expect(document.activeElement).toBe(launcher);
  });

  it('a press outside dismisses; the launcher inside the root still toggles', () => {
    render(<Dropdown />);
    const launcher = screen.getByText('launcher');
    fireEvent.click(launcher);
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.pointerDown(launcher);
    fireEvent.click(launcher);
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(launcher);
    fireEvent.pointerDown(screen.getByText('outside'));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('a floating menu ignores presses on a marked ⋯ launcher and closes on scroll', () => {
    const onDismiss = vi.fn();
    render(
      <div>
        <button type="button" {...menuTriggerProps}>
          more
        </button>
        <AdeFloatingMenu x={40} y={40} label="Row" onDismiss={onDismiss}>
          <Item label="Rename" />
        </AdeFloatingMenu>
      </div>,
    );
    const press = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 });
    fireEvent(screen.getByText('more'), press);
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.scroll(window);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('a ⋯ click on the open row closes its menu, another row opens its own', () => {
    const open = { kind: 'card', cardId: 'c1', x: 1, y: 1 } as const;
    expect(toggleMenu(open, { kind: 'card', cardId: 'c1', x: 5, y: 5 })).toBeNull();
    expect(toggleMenu(open, { kind: 'card', cardId: 'c2', x: 5, y: 5 })).toEqual({ kind: 'card', cardId: 'c2', x: 5, y: 5 });
    expect(toggleMenu(null, open)).toBe(open);
  });
});
