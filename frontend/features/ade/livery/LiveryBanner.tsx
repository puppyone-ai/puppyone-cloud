'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  paintLiveryToCanvas,
  type LiveryFamily,
  type LiveryStarMember,
} from './liveryEngine';
import { liveryEdgeScrimGradient } from './liveryHelpers';

export interface LiveryBannerProps {
  family: LiveryFamily;
  seed: number;
  members?: readonly LiveryStarMember[];
  activityBuckets?: readonly number[];
  edgeScrim?: boolean;
  previewMode?: boolean;
  freeSpanRatio?: readonly [number, number];
  className?: string;
}

export function LiveryBanner({
  family,
  seed,
  members,
  activityBuckets,
  edgeScrim = false,
  previewMode = false,
  freeSpanRatio,
  className,
}: LiveryBannerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const hasWorkingStar =
    family === 'stars' && !previewMode && Boolean(members?.some(member => member.working));

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const w = Math.max(1, Math.round(rect.width));
      const h = Math.max(1, Math.round(rect.height));
      setSize(prev => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || size.w <= 0 || size.h <= 0) return;

    const freeSpan: readonly [number, number] | undefined = freeSpanRatio
      ? [Math.round(size.w * freeSpanRatio[0]), Math.round(size.w * freeSpanRatio[1])]
      : undefined;

    paintLiveryToCanvas(canvas, {
      family,
      seed,
      width: size.w,
      height: size.h,
      opt: {
        members,
        activityBuckets,
        freeSpan,
        previewMode,
      },
    });
  }, [activityBuckets, family, freeSpanRatio, members, previewMode, seed, size.h, size.w]);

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
      <canvas
        ref={canvasRef}
        style={{ width: '100%', height: '100%', display: 'block' }}
      />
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
