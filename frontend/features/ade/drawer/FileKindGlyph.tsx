'use client';

/**
 * The desktop's line file icons (`FileIcon`, "default" theme in
 * `assets/file-icons.json`) for the kinds the empty folder offers. Paths,
 * inks and stroke rules are the catalog's: a "line" stroke is its value over
 * the icon size (capped at 18), a "multiplied" stroke is the viewbox over the
 * size times its value.
 */
import React from 'react';

type GlyphKind = 'folder' | 'markdown' | 'spreadsheet' | 'html' | 'whiteboard' | 'file';

const EXT_KIND: Record<string, GlyphKind> = {
  md: 'markdown',
  markdown: 'markdown',
  csv: 'spreadsheet',
  tsv: 'spreadsheet',
  html: 'html',
  htm: 'html',
  excalidraw: 'whiteboard',
};

function glyphKind(name: string, folder: boolean): GlyphKind {
  if (folder) return 'folder';
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  return EXT_KIND[ext] ?? 'file';
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

export function FileKindGlyph({
  name,
  folder = false,
  size = 18,
}: {
  name: string;
  folder?: boolean;
  size?: number;
}) {
  const denom = Math.min(Math.max(size, 1), 18);
  const line = (value: number) => round3(value / denom);
  const svg = (viewBox: string, children: React.ReactNode, extra?: React.SVGProps<SVGSVGElement>) => (
    <svg
      width={size}
      height={size}
      viewBox={viewBox}
      fill="none"
      aria-hidden="true"
      style={{ display: 'block', flexShrink: 0 }}
      {...extra}
    >
      {children}
    </svg>
  );

  switch (glyphKind(name, folder)) {
    case 'folder':
      return svg(
        '-3 -3 30 30',
        <>
          <path
            d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"
            stroke="currentColor"
            strokeWidth={line(30)}
            strokeLinejoin="round"
          />
          <path d="M2 10h20" stroke="currentColor" strokeWidth={line(30)} strokeLinecap="round" />
        </>,
      );
    case 'spreadsheet': {
      const ink = 'var(--po-file-accent-sheet)';
      return svg(
        '0 0 18 18',
        <>
          <rect
            x="3.5"
            y="3.5"
            width="11"
            height="11"
            rx="1.25"
            fill="color-mix(in srgb, var(--po-file-icon-body) 65%, transparent)"
            stroke={ink}
            strokeWidth={line(18)}
            strokeLinejoin="round"
          />
          <path d="M3.8 9h10.4M9 3.8v10.4" stroke={ink} strokeWidth={round3(18 / denom) * 0.78} opacity="0.82" />
        </>,
      );
    }
    case 'html':
      return svg(
        '0 0 18 18',
        <>
          <rect x="3.5" y="3.5" width="11" height="11" rx="1.5" />
          <path d="M3.5 6.75h11" strokeWidth={line(15.3)} opacity="0.7" />
        </>,
        {
          stroke: 'var(--po-file-accent-html)',
          strokeWidth: line(18),
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
      );
    case 'whiteboard':
      return svg(
        '0 0 18 18',
        <>
          <rect x="3.5" y="3.5" width="11" height="11" rx="1.5" />
          <rect x="5.75" y="5.75" width="2.9" height="2.9" rx="0.5" />
          <circle cx="11.15" cy="11.15" r="1.5" />
          <path d="m8.65 8.65 1.45 1.45" />
        </>,
        {
          stroke: 'var(--po-accent)',
          strokeWidth: line(18),
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
      );
    default: {
      // "markdown" is the catalog's blank page ("file") with two text lines.
      const lines = glyphKind(name, folder) === 'markdown';
      return svg(
        '0 0 18 18',
        <>
          <path
            d="M5.1 2.75h5.65l2.6 2.65v8.5c0 .5-.4.9-.9.9h-7.35c-.5 0-.9-.4-.9-.9V3.65c0-.5.4-.9.9-.9Z"
            stroke="currentColor"
            strokeWidth={line(18)}
            strokeLinejoin="round"
          />
          <path d="M10.75 2.95v2.45h2.4" stroke="currentColor" strokeWidth={line(18)} strokeLinejoin="round" />
          {lines && (
            <path d="M5.85 9.25h5.2M5.85 11.75h3.65" stroke="currentColor" strokeWidth={line(18)} strokeLinecap="round" />
          )}
        </>,
      );
    }
  }
}
