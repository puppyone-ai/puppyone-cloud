import React, { useSyncExternalStore } from 'react';
import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CollapsiblePaneFrame } from '@/features/ade/motion/motionPrimitives';
import { useAdePanes } from '@/features/ade/motion/useAdePanes';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';

function Harness({ library }: { library: AdeLibraryStore }) {
  const state = useSyncExternalStore(library.subscribe, library.getSnapshot);
  const panes = useAdePanes(library, state, true);
  return (
    <CollapsiblePaneFrame
      side="left"
      open={panes.sidebar.open}
      width={panes.sidebar.width}
      resizing={panes.sidebar.tracking}
      keepResizeHandle={panes.sidebar.dragging}
      data-testid="sidebar"
      resizeHandle={<div data-testid="gutter" onPointerDown={panes.sidebar.onPointerDown} />}
    >
      <nav />
    </CollapsiblePaneFrame>
  );
}

function pointer(type: string, clientX: number) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY: 300, button: 0 });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  return event;
}

function drag(gutter: HTMLElement, from: number, to: number) {
  fireEvent(gutter, pointer('pointerdown', from));
  act(() => {
    window.dispatchEvent(pointer('pointermove', to));
    window.dispatchEvent(pointer('pointerup', to));
  });
}

describe('ADE pane resize', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
  });
  afterEach(() => vi.unstubAllGlobals());

  it('reopens at the stored width after a drag collapsed the sidebar', () => {
    const library = new AdeLibraryStore('pane-test');
    library.setSidebarWidth(320);
    const view = render(<Harness library={library} />);
    const frame = view.getByTestId('sidebar');

    drag(view.getByTestId('gutter'), 320, 10);
    expect(library.getSnapshot().sidebarCollapsed).toBe(true);
    // Desktop's commit: a drag collapse stores the minimum as the width Show reopens at.
    expect(library.getSnapshot().sidebarWidth).toBe(220);

    act(() => library.setSidebarCollapsed(false));
    expect(frame.style.getPropertyValue('--ade-pane-frame-width')).toBe('220px');
    expect(frame.style.getPropertyValue('--ade-pane-content-width')).toBe('220px');
  });

  it('a plain drag commits one width and the frame follows it', () => {
    const library = new AdeLibraryStore('pane-test');
    library.setSidebarWidth(260);
    const view = render(<Harness library={library} />);

    drag(view.getByTestId('gutter'), 260, 340);
    expect(library.getSnapshot().sidebarWidth).toBe(340);
    expect(library.getSnapshot().sidebarCollapsed).toBe(false);
    const frame = view.getByTestId('sidebar');
    expect(frame.style.getPropertyValue('--ade-pane-frame-width')).toBe('340px');
    expect(document.body.classList.contains('ade-pane-resizing')).toBe(false);
  });
});
