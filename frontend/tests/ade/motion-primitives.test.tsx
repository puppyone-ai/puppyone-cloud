import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  CollapsiblePaneFrame,
  DISCLOSURE_DURATION_MS,
  DisclosureReveal,
  PANE_MOTION_DURATION_MS,
  disclosureProgress,
} from '@/features/ade/motion/motionPrimitives';
import { AdeFileTileIcon } from '@/features/ade/drawer/AdeFileTileIcon';

describe('Rust-parity ADE motion primitives', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('matches Rust ui/motion.rs symmetric jerk-limited trapezoid profile', () => {
    expect(DISCLOSURE_DURATION_MS).toBe(220);
    expect(PANE_MOTION_DURATION_MS).toBe(360);
    expect(disclosureProgress(0)).toBe(0);
    expect(disclosureProgress(1)).toBe(1);
    expect(disclosureProgress(0.5)).toBeCloseTo(0.5, 6);

    // Symmetry: f(1 - t) === 1 - f(t) and strict monotonicity.
    let prev = -1;
    for (let i = 0; i <= 40; i += 1) {
      const t = i / 40;
      const p = disclosureProgress(t);
      expect(p).toBeGreaterThanOrEqual(prev);
      expect(disclosureProgress(1 - t)).toBeCloseTo(1 - p, 5);
      prev = p;
    }

    // Constant-speed middle plateau between 0.22 and 0.78.
    const d1 = disclosureProgress(0.45) - disclosureProgress(0.35);
    const d2 = disclosureProgress(0.65) - disclosureProgress(0.55);
    expect(d1).toBeCloseTo(d2, 5);
  });

  it('CollapsiblePaneFrame retains closing content at fixed width until transitionend', () => {
    const { rerender, container } = render(
      <CollapsiblePaneFrame side="left" open width={320}>
        <div data-testid="sidebar-body">Sidebar Content</div>
      </CollapsiblePaneFrame>,
    );

    const frame = container.querySelector('.ade-collapsible-frame') as HTMLElement;
    expect(frame.dataset.panePhase).toBe('expanded');
    expect(frame.style.getPropertyValue('--ade-pane-frame-width')).toBe('320px');
    expect(frame.style.getPropertyValue('--ade-pane-content-width')).toBe('320px');
    expect(screen.getByTestId('sidebar-body')).toBeTruthy();

    // Begin closing: frame width animates to 0px while content width stays pinned at 320px.
    rerender(
      <CollapsiblePaneFrame side="left" open={false} width={320}>
        <div data-testid="sidebar-body">Sidebar Content</div>
      </CollapsiblePaneFrame>,
    );
    expect(frame.dataset.panePhase).toBe('collapsing');
    expect(frame.style.getPropertyValue('--ade-pane-frame-width')).toBe('0px');
    expect(frame.style.getPropertyValue('--ade-pane-content-width')).toBe('320px');
    expect(screen.getByTestId('sidebar-body')).toBeTruthy();

    // Settle on width transitionend -> unmounts hidden body cleanly.
    const evt = new Event('transitionend', { bubbles: true });
    Object.defineProperty(evt, 'propertyName', { value: 'width' });
    act(() => {
      fireEvent(frame, evt);
    });
    expect(frame.dataset.panePhase).toBe('collapsed');
    expect(screen.queryByTestId('sidebar-body')).toBeNull();
  });

  it('CollapsiblePaneFrame with a collapsed layer narrows to it and shows it only while closed', () => {
    const frameFor = (open: boolean) => (
      <CollapsiblePaneFrame
        side="left"
        open={open}
        width={320}
        collapsedWidth={61}
        collapsedContent={<div data-testid="rail">Rail</div>}
      >
        <div data-testid="sidebar-body">Sidebar Content</div>
      </CollapsiblePaneFrame>
    );
    const { rerender, container } = render(frameFor(true));
    const frame = container.querySelector('.ade-collapsible-frame') as HTMLElement;
    expect(screen.queryByTestId('rail')).toBeNull();

    rerender(frameFor(false));
    expect(frame.style.getPropertyValue('--ade-pane-frame-width')).toBe('61px');
    expect(frame.style.getPropertyValue('--ade-pane-collapsed-width')).toBe('61px');
    const layer = screen.getByTestId('rail').parentElement as HTMLElement;
    expect(layer.dataset.visible).toBe('true');
    expect(layer.getAttribute('aria-hidden')).toBeNull();

    const settle = () => {
      const evt = new Event('transitionend', { bubbles: true });
      Object.defineProperty(evt, 'propertyName', { value: 'width' });
      act(() => {
        fireEvent(frame, evt);
      });
    };
    settle();
    expect(screen.queryByTestId('sidebar-body')).toBeNull();
    expect(screen.getByTestId('rail')).toBeTruthy();

    // Reopening fades the rail out while the frame widens, then drops it.
    rerender(frameFor(true));
    expect(frame.style.getPropertyValue('--ade-pane-frame-width')).toBe('320px');
    expect((screen.getByTestId('rail').parentElement as HTMLElement).dataset.visible).toBe('false');
    settle();
    expect(screen.queryByTestId('rail')).toBeNull();
  });

  it('CollapsiblePaneFrame disables transition during live sash resizing', () => {
    const { container } = render(
      <CollapsiblePaneFrame side="right" open width={560} resizing>
        <div>Drawer</div>
      </CollapsiblePaneFrame>,
    );
    const frame = container.querySelector('.ade-collapsible-frame') as HTMLElement;
    expect(frame.dataset.panePhase).toBe('resizing');
    expect(frame.dataset.paneResizing).toBe('true');
  });

  it('DisclosureReveal snaps immediately when suspendAnimation is true and never animates on mount', () => {
    const { rerender } = render(
      <DisclosureReveal open={false} suspendAnimation>
        <div data-testid="fold-body">Hidden Rows</div>
      </DisclosureReveal>,
    );
    expect(screen.queryByTestId('fold-body')).toBeNull();

    rerender(
      <DisclosureReveal open suspendAnimation>
        <div data-testid="fold-body">Hidden Rows</div>
      </DisclosureReveal>,
    );
    expect(screen.getByTestId('fold-body')).toBeTruthy();

    rerender(
      <DisclosureReveal open={false} suspendAnimation>
        <div data-testid="fold-body">Hidden Rows</div>
      </DisclosureReveal>,
    );
    expect(screen.queryByTestId('fold-body')).toBeNull();
  });

  it('renders layered v1.2.3 moving parts for 48px Grid tiles and static img for 18px List icons', () => {
    const folder = render(<AdeFileTileIcon name="Docs" type="folder" childrenCount={3} dark={false} size={48} />);
    expect(folder.container.querySelector('.ade-tile-part-flap')).toBeTruthy();
    expect(folder.container.querySelector('.ade-tile-part-papers')).toBeTruthy();
    expect(folder.container.querySelector('.ade-tile-part-shadow')).toBeTruthy();

    const audio = render(<AdeFileTileIcon name="track.mp3" dark={false} size={48} />);
    expect(audio.container.querySelector('.ade-tile-part-reel-l')).toBeTruthy();
    expect(audio.container.querySelector('.ade-tile-part-reel-r')).toBeTruthy();

    const video = render(<AdeFileTileIcon name="demo.mp4" dark={false} size={48} />);
    expect(video.container.querySelector('.ade-tile-part-video-reel')).toBeTruthy();

    const archive = render(<AdeFileTileIcon name="bundle.zip" dark={false} size={48} />);
    expect(archive.container.querySelector('.ade-tile-part-lid')).toBeTruthy();

    const db = render(<AdeFileTileIcon name="events.duckdb" dark={false} size={48} />);
    expect(db.container.querySelector('.ade-tile-part-cap')).toBeTruthy();

    const photo = render(<AdeFileTileIcon name="hero.png" dark={false} size={48} />);
    expect(photo.container.querySelector('.ade-tile-part-photo')).toBeTruthy();

    const markdown = render(<AdeFileTileIcon name="README.md" dark={false} size={48} />);
    expect(markdown.container.querySelector('.ade-tile-part-curl')).toBeTruthy();
    expect(markdown.container.querySelector('img')?.getAttribute('src')).toBe('/ade/file-tiles/body/light/markdown.svg');

    const small = render(<AdeFileTileIcon name="README.md" dark size={18} />);
    expect(small.container.querySelector('.ade-tile-part-curl')).toBeNull();
    expect(small.container.querySelector('img')?.getAttribute('src')).toBe('/ade/file-tiles/dark/markdown.svg');
  });
});
