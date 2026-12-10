'use client';

import React from 'react';
import {
  COMPUTER_SHAPE_META,
  computerMarkBodyHex,
  ellipsePath,
  polygonPath,
  roundedRectPath,
} from './computerShapes';
import type { ComputerShape } from '../types';

export interface ComputerMarkProps {
  shape: ComputerShape;
  color: number;
  size?: number;
  dark?: boolean;
  /** Override ink color (e.g. direct-on-livery monochrome white/charcoal). */
  inkOverride?: string;
  /** Show blinking cursor or status LED while an Agent is working. */
  busy?: boolean;
  className?: string;
}

interface VectorLayer {
  d: string;
  opacity?: number;
  evenOdd?: boolean;
}

interface CylinderWallSpec {
  cx: number;
  topY: number;
  bottomY: number;
  rx: number;
  topRy: number;
  bottomRy: number;
}

function buildCylinderWall({
  cx,
  topY,
  bottomY,
  rx,
  topRy,
  bottomRy,
}: CylinderWallSpec): string {
  const parts = [
    `M${cx - rx} ${topY}`,
    `A${rx} ${topRy} 0 0 0 ${cx + rx} ${topY}`,
    `L${cx + rx} ${bottomY}`,
  ];
  if (bottomRy > 0.001) {
    parts.push(`A${rx} ${bottomRy} 0 0 1 ${cx - rx} ${bottomY}`);
  } else {
    parts.push(`L${cx - rx} ${bottomY}`);
  }
  parts.push('Z');
  return parts.join(' ');
}

function getShapeLayers(shape: ComputerShape, dark: boolean): VectorLayer[] {
  switch (shape) {
    case 'macbook':
      return [
        {
          d: `${roundedRectPath(3.0, 3.5, 18.0, 12.5, 2.0)} ${roundedRectPath(4.6, 5.0, 14.8, 9.4, 1.0)}`,
          evenOdd: true,
        },
        { d: roundedRectPath(1.0, 17.0, 22.0, 2.6, 1.3) },
      ];
    case 'apple2':
      return [
        {
          d: `${roundedRectPath(6.0, 1.8, 12.0, 10.6, 1.6)} ${roundedRectPath(7.6, 3.4, 8.8, 7.4, 0.9)}`,
          evenOdd: true,
        },
        { d: roundedRectPath(8.4, 12.4, 7.2, 2.2, 0), opacity: 0.7 },
        {
          d: [
            'M2.6 14.6 L21.4 14.6 A1 1 0 0 1 22.36 15.87 L20.86 21.07 A1 1 0 0 1 19.9 21.8 L4.1 21.8 A1 1 0 0 1 3.14 21.07 L1.64 15.87 A1 1 0 0 1 2.6 14.6 Z',
            roundedRectPath(5.2, 16.8, 13.6, 1.1, 0.55),
            roundedRectPath(5.8, 19.0, 12.4, 1.1, 0.55),
          ].join(' '),
          evenOdd: true,
        },
      ];
    case 'lisa':
      return [
        {
          d: [
            roundedRectPath(1.5, 4.0, 21.0, 13.0, 1.8),
            roundedRectPath(3.2, 5.7, 10.6, 8.4, 0.8),
            roundedRectPath(15.6, 6.6, 5.0, 1.3, 0.4),
            roundedRectPath(15.6, 10.8, 5.0, 1.3, 0.4),
          ].join(' '),
          evenOdd: true,
        },
        { d: roundedRectPath(4.0, 18.6, 16.0, 3.0, 1.0) },
      ];
    case 'mac1984':
      return [
        { d: roundedRectPath(5.5, 19.4, 13.0, 3.0, 1.0), opacity: 0.7 },
        {
          d: [
            roundedRectPath(4.0, 1.5, 16.0, 18.5, 2.6),
            roundedRectPath(6.4, 3.6, 11.2, 9.0, 1.4),
            roundedRectPath(12.6, 15.3, 4.8, 1.2, 0.6),
          ].join(' '),
          evenOdd: true,
        },
      ];
    case 'nextcube':
      return [
        {
          d: polygonPath([[12, 2], [21, 6.6], [12, 11.2], [3, 6.6]]),
          opacity: dark ? 1.0 : 0.55,
        },
        {
          d: polygonPath([[3, 6.6], [12, 11.2], [12, 22], [3, 17.4]]),
          opacity: dark ? 0.76 : 1.0,
        },
        {
          d: polygonPath([[12, 11.2], [21, 6.6], [21, 17.4], [12, 22]]),
          opacity: dark ? 0.52 : 0.8,
        },
      ];
    case 'imacg3':
      return [
        { d: polygonPath([[8.6, 19.4], [15.4, 19.4], [16.4, 22], [7.6, 22]]), opacity: 0.7 },
        {
          d: [
            'M6 2 L18 2 A4 4 0 0 1 22 6 L22 14.4 C22 17.4 19.4 19.6 16 19.6 L8 19.6 C4.6 19.6 2 17.4 2 14.4 L2 6 A4 4 0 0 1 6 2 Z',
            roundedRectPath(5.0, 4.0, 14.0, 9.6, 1.4),
          ].join(' '),
          evenOdd: true,
        },
      ];
    case 'imacg4':
      return [
        { d: 'M5 22.2 A7 4.4 0 0 1 19 22.2 Z', opacity: 0.7 },
        { d: roundedRectPath(11.2, 12.2, 1.6, 6.4, 0.8) },
        {
          d: `${roundedRectPath(3.5, 2.0, 17.0, 10.8, 1.6)} ${roundedRectPath(4.9, 3.4, 14.2, 8.0, 0.8)}`,
          evenOdd: true,
        },
      ];
    case 'macpro13': {
      const topRing = `${ellipsePath(12.0, 3.6, 5.5, 1.7)} ${ellipsePath(12.0, 3.6, 2.6, 0.8)}`;
      const wall = buildCylinderWall({
        cx: 12.0,
        topY: 3.6,
        bottomY: 20.4,
        rx: 5.5,
        topRy: 1.55,
        bottomRy: 1.7,
      });
      return dark
        ? [{ d: wall, opacity: 0.78 }, { d: topRing, evenOdd: true }]
        : [{ d: topRing, opacity: 0.6, evenOdd: true }, { d: wall }];
    }
    case 'thinkpad':
      return [
        {
          d: `${roundedRectPath(3.0, 3.5, 18.0, 12.5, 1.0)} ${roundedRectPath(4.6, 5.0, 14.8, 9.4, 0.5)}`,
          evenOdd: true,
        },
        {
          d: `${roundedRectPath(1.0, 17.0, 22.0, 2.6, 0.9)} ${ellipsePath(12.0, 18.3, 0.95, 0.95)}`,
          evenOdd: true,
        },
      ];
    case 'spectrum': {
      const stripes = [0, 1, 2, 3].map(i => {
        const x0 = 15.1 + i * 1.25;
        return polygonPath([
          [x0, 16.2],
          [x0 + 1.65, 10.8],
          [x0 + 2.37, 10.8],
          [x0 + 0.72, 16.2],
        ]);
      });
      return [
        {
          d: [
            roundedRectPath(1.5, 7.5, 21.0, 10.0, 1.6),
            roundedRectPath(3.5, 9.4, 11.0, 1.1, 0.5),
            roundedRectPath(3.5, 11.6, 11.0, 1.1, 0.5),
            roundedRectPath(5.6, 13.8, 8.9, 1.1, 0.5),
            ...stripes,
          ].join(' '),
          evenOdd: true,
        },
      ];
    }
    case 'cray1': {
      const cap = ellipsePath(12.0, 2.6, 6.0, 1.4);
      const column = [
        buildCylinderWall({
          cx: 12.0,
          topY: 2.6,
          bottomY: 16.2,
          rx: 6.0,
          topRy: 1.28,
          bottomRy: 0,
        }),
        roundedRectPath(8.65, 4.25, 0.7, 11.45, 0.35),
        roundedRectPath(11.65, 4.4, 0.7, 11.3, 0.35),
        roundedRectPath(14.65, 4.25, 0.7, 11.45, 0.35),
      ].join(' ');
      const bench =
        'M3 16.2 H21 A1 1 0 0 1 22 17.2 V19.8 A2.6 2.6 0 0 1 19.4 22.4 H4.6 A2.6 2.6 0 0 1 2 19.8 V17.2 A1 1 0 0 1 3 16.2 Z';
      const baseLayers: VectorLayer[] = dark
        ? [{ d: column, opacity: 0.78, evenOdd: true }, { d: cap }]
        : [{ d: cap, opacity: 0.65 }, { d: column, evenOdd: true }];
      return [...baseLayers, { d: bench, opacity: 0.6 }];
    }
    case 'alto':
      return [
        {
          d: `${roundedRectPath(6.0, 1.4, 12.0, 15.4, 1.4)} ${roundedRectPath(7.4, 2.8, 9.2, 12.4, 0.6)}`,
          evenOdd: true,
        },
        { d: roundedRectPath(3.0, 18.6, 18.0, 3.2, 1.0) },
      ];
  }
}

export function ComputerMark({
  shape,
  color,
  size = 18,
  dark = false,
  inkOverride,
  busy = false,
  className,
}: ComputerMarkProps) {
  const fill = inkOverride ?? computerMarkBodyHex(color, dark);
  const layers = getShapeLayers(shape, dark);
  const meta = COMPUTER_SHAPE_META[shape];

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
      style={{ flexShrink: 0, display: 'block' }}
    >
      {layers.map((layer, index) => (
        <path
          key={index}
          d={layer.d}
          fill={fill}
          fillOpacity={layer.opacity ?? 1}
          fillRule={layer.evenOdd ? 'evenodd' : 'nonzero'}
        />
      ))}
      {busy && meta.screen && (
        <rect
          x={meta.screen[0] + 1.5}
          y={meta.screen[1] + meta.screen[3] - 3.4}
          width={2.4}
          height={1.6}
          rx={0.4}
          fill={fill}
          className="ade-computer-busy-blink"
        />
      )}
      {busy && meta.led && (
        <circle
          cx={meta.led[0]}
          cy={meta.led[1]}
          r={1.15}
          fill="var(--po-ade-led-phosphor)"
          className="ade-computer-busy-blink"
        />
      )}
    </svg>
  );
}
