'use client';

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  LIVERY_CANVAS_WIDTH,
  liveryAnchor,
  liveryPicture,
  type LiveryFamily,
  type LiveryStarMember,
} from './liveryEngine';
import { liveryEdgeScrimGradient } from './liveryHelpers';

// Layout effects only run in the browser; on the server there is nothing to paint.
const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

export interface LiveryBannerProps {
  family: LiveryFamily;
  seed: number;
  members?: readonly LiveryStarMember[];
  activityBuckets?: readonly number[];
  edgeScrim?: boolean;
  previewMode?: boolean;
  className?: string;
}

/**
 * A livery pasted on its banner: one picture per livery, painted once at
 * `LIVERY_CANVAS_WIDTH` and shown 1:1, cropped by the banner. Resizing the
 * banner (a pane drag, a window resize) only moves the crop; nothing is
 * painted again. Only a new height or new live data (members, activity)
 * paints a new picture.
 */
export function LiveryBanner({
  family,
  seed,
  members,
  activityBuckets,
  edgeScrim = false,
  previewMode = false,
  className,
}: LiveryBannerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [height, setHeight] = useState(0);
  const hasWorkingStar =
    family === 'stars' && !previewMode && Boolean(members?.some(member => member.working));

  // Banners have fixed heights; widths are ignored on purpose.
  useBrowserLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const h = Math.max(1, Math.round(el.getBoundingClientRect().height));
      setHeight(prev => (prev === h ? prev : h));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const picture = useMemo(
    () =>
      height > 0
        ? liveryPicture({ family, seed, height, opt: { members, activityBuckets, previewMode } })
        : null,
    [activityBuckets, family, height, members, previewMode, seed],
  );

  useBrowserLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !picture) return;
    canvas.width = picture.canvas.width;
    canvas.height = picture.canvas.height;
    canvas.getContext('2d')?.drawImage(picture.canvas, 0, 0);
  }, [picture]);

  const anchor = liveryAnchor(family);

  return (
    <div
      ref={containerRef}
      className={className}
      style={{
        position: 'absolute',
        inset: 0,
        overflow: 'hidden',
        pointerEvents: 'none',
      }}
      aria-hidden="true"
    >
      {picture && (
        <canvas
          ref={canvasRef}
          data-livery-anchor={anchor}
          style={{
            position: 'absolute',
            top: 0,
            height: '100%',
            width: LIVERY_CANVAS_WIDTH,
            // Only a banner wider than the picture stretches it.
            minWidth: '100%',
            maxWidth: 'none',
            display: 'block',
            ...(anchor === 'end' ? { right: 0 } : { left: '50%', transform: 'translateX(-50%)' }),
          }}
        />
      )}
      {hasWorkingStar && <span className="ade-livery-star-twinkle" />}
      {edgeScrim && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            background: liveryEdgeScrimGradient(family, seed),
          }}
        />
      )}
    </div>
  );
}
