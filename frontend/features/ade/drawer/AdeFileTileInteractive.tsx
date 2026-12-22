'use client';

import React, { useId } from 'react';

export type AdeFileTileKind =
  | 'folder'
  | 'folder-empty'
  | 'app'
  | 'context-map'
  | 'workflow'
  | 'whiteboard'
  | 'markdown'
  | 'json'
  | 'html'
  | 'pdf'
  | 'word'
  | 'excel'
  | 'spreadsheet'
  | 'presentation'
  | 'database'
  | 'code'
  | 'image'
  | 'audio'
  | 'video'
  | 'archive'
  | 'document'
  | 'text'
  | 'binary'
  | 'file';

interface ShadowSpec {
  cx: number;
  cy: number;
  rx: number;
}

interface CurlSpec {
  x: number;
  y: number;
  rotDeg: number;
  ox: number;
  oy: number;
  flapColor: string;
  hideColor: string;
}

/** Exact Rust `file_tile_icon/spec.rs` contact shadow specs (ry = 1.8). */
function getShadowSpec(kind: AdeFileTileKind): ShadowSpec {
  switch (kind) {
    case 'folder':
    case 'folder-empty':
      return { cx: 24, cy: 44.4, rx: 18 };
    case 'word':
    case 'document':
    case 'pdf':
      return { cx: 24, cy: 44.5, rx: 15 };
    case 'presentation':
      return { cx: 24, cy: 40.8, rx: 19 };
    case 'image':
      return { cx: 24, cy: 43.6, rx: 15 };
    case 'audio':
      return { cx: 24, cy: 40.4, rx: 19 };
    case 'video':
      return { cx: 26, cy: 43.8, rx: 19 };
    case 'archive':
      return { cx: 24, cy: 44.2, rx: 19 };
    case 'database':
    case 'app':
      return { cx: 24, cy: 43.4, rx: 14 };
    case 'whiteboard':
      return { cx: 24, cy: 42.6, rx: 17 };
    default:
      return { cx: 24, cy: 44.4, rx: 14 };
  }
}

/** Exact Rust `file_tile_icon/spec.rs` corner curl specs for all 15 paper kinds. */
function getCurlSpec(kind: AdeFileTileKind): CurlSpec | null {
  switch (kind) {
    case 'markdown':
      return { x: 39, y: 44, rotDeg: 0, ox: 24, oy: 24, flapColor: '#E7E1D4', hideColor: 'var(--po-ade-file-tile-ground, var(--po-canvas))' };
    case 'word':
    case 'document':
      return { x: 36, y: 44, rotDeg: 0, ox: 24, oy: 24, flapColor: '#E7E1D4', hideColor: '#F7F4EC' };
    case 'pdf':
      return { x: 37, y: 43.5, rotDeg: -3, ox: 24, oy: 24, flapColor: '#E7E1D4', hideColor: '#EEE9DE' };
    case 'code':
      return { x: 38, y: 43.5, rotDeg: 0, ox: 24, oy: 24, flapColor: '#4A4843', hideColor: 'var(--po-ade-file-tile-ground, var(--po-canvas))' };
    case 'whiteboard':
      return { x: 32, y: 39, rotDeg: -6, ox: 19, oy: 26, flapColor: '#E3BC45', hideColor: 'var(--po-ade-file-tile-ground, var(--po-canvas))' };
    case 'text':
    case 'excel':
    case 'spreadsheet':
    case 'html':
    case 'json':
    case 'context-map':
    case 'workflow':
    case 'binary':
    case 'file':
      return { x: 38, y: 43.5, rotDeg: 0, ox: 24, oy: 24, flapColor: '#E7E1D4', hideColor: 'var(--po-ade-file-tile-ground, var(--po-canvas))' };
    default:
      return null;
  }
}

function FolderKineticLayers({ empty, gradId }: { empty: boolean; gradId: string }) {
  return (
    <>
      <path d="M6 13.5a2 2 0 0 1 2-2h9.5l2.6 2.8H40a2 2 0 0 1 2 2V42H6z" fill="#CFA95A" />
      <defs>
        <linearGradient id={gradId} x1="0" y1="19" x2="0" y2="27" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#C6A052" />
          <stop offset="1" stopColor="#7E5F22" />
        </linearGradient>
      </defs>
      <rect x="6.6" y="18.4" width="34.8" height="9" rx="1" fill={`url(#${gradId})`} />
      {!empty && (
        <g className="ade-tile-part-papers">
          <rect x="9.5" y="15.4" width="29" height="7" rx="0.6" fill="#FFFDF7" />
        </g>
      )}
      <g className="ade-tile-part-flap">
        <rect x="5" y="19" width="38" height="25" rx="2" fill="#E9C77C" />
        <path d="M6.6 19.8h34.8" stroke="#F5DC9E" strokeWidth="1" />
      </g>
    </>
  );
}

function ArchiveKineticLayers() {
  return (
    <>
      <path d="M6 19.5l4.2-7.5h27.6l4.2 7.5z" fill="#6b4a2a" />
      <rect x="6" y="19.5" width="36" height="24" fill="#C89A62" />
      <rect x="6" y="19.5" width="36" height="1.4" fill="#b4864f" />
      <rect x="20.9" y="19.5" width="6.2" height="10" fill="#EFDCB4" />
      <rect x="9.5" y="33" width="10" height="7" rx="0.5" fill="#F7F1E3" />
      <path d="M11 35.6h7M11 37.8h4.5" stroke="#b8b0a1" strokeWidth="0.8" strokeLinecap="round" />
      <g className="ade-tile-part-lid">
        <path d="M6 19.5l4.2-7.5h27.6l4.2 7.5z" fill="#DDB37C" />
        <path d="M24 12v7.5" stroke="#b98a55" strokeWidth="0.8" />
        <path d="M21.6 12h4.8l.7 7.5h-6.2z" fill="#EFDCB4" />
      </g>
    </>
  );
}

function DatabaseKineticLayers() {
  return (
    <>
      <path d="M12 10.5v25c0 2.2 5.4 4 12 4s12-1.8 12-4v-25" fill="#397c8f" />
      <path d="M12 19c0 2.2 5.4 4 12 4s12-1.8 12-4M12 27.3c0 2.2 5.4 4 12 4s12-1.8 12-4" stroke="#2a5f6d" strokeWidth="1.2" fill="none" />
      <ellipse cx="24" cy="10.5" rx="12" ry="4" fill="#1f4c58" />
      <g className="ade-tile-part-cap">
        <ellipse cx="24" cy="10.5" rx="12" ry="4" fill="#7FB4C3" />
      </g>
    </>
  );
}

function AudioKineticLayers() {
  return (
    <>
      <rect x="4" y="12" width="40" height="27" rx="2.5" fill="#2f2d2a" />
      <rect x="7.5" y="14.5" width="33" height="15" rx="1.3" fill="#F3EEE2" />
      <path d="M7.5 15.8a1.3 1.3 0 0 1 1.3-1.3h30.4a1.3 1.3 0 0 1 1.3 1.3V18h-33z" fill="#8465a5" />
      <rect x="14" y="20.5" width="20" height="7" rx="3.5" fill="#2f2d2a" />
      <path d="M12.5 39l1.8-6h19.4l1.8 6z" fill="#46433f" />
      <g className="ade-tile-part-reel-l">
        <circle cx="18" cy="24" r="2.6" fill="#F3EEE2" />
        <circle cx="18" cy="24" r="1.15" fill="#2F2D2A" />
        <rect x="17.6" y="21.4" width="0.8" height="1.3" fill="#2F2D2A" />
        <rect x="17.6" y="21.4" width="0.8" height="1.3" fill="#2F2D2A" transform="rotate(120 18 24)" />
        <rect x="17.6" y="21.4" width="0.8" height="1.3" fill="#2F2D2A" transform="rotate(240 18 24)" />
      </g>
      <g className="ade-tile-part-reel-r">
        <circle cx="30" cy="24" r="2.6" fill="#F3EEE2" />
        <circle cx="30" cy="24" r="1.15" fill="#2F2D2A" />
        <rect x="29.6" y="21.4" width="0.8" height="1.3" fill="#2F2D2A" />
        <rect x="29.6" y="21.4" width="0.8" height="1.3" fill="#2F2D2A" transform="rotate(120 30 24)" />
        <rect x="29.6" y="21.4" width="0.8" height="1.3" fill="#2F2D2A" transform="rotate(240 30 24)" />
      </g>
    </>
  );
}

const VIDEO_SPROCKETS = [23.5, 26.1, 28.7, 31.3, 33.9, 36.5, 39.1, 41.7];

function VideoKineticLayers() {
  return (
    <>
      <rect x="21" y="36.4" width="24" height="7" fill="#2a2926" />
      {VIDEO_SPROCKETS.map(x => (
        <React.Fragment key={x}>
          <rect x={x} y="37.2" width="1.3" height="1.1" rx="0.2" fill="#d9d3c6" />
          <rect x={x} y="41.5" width="1.3" height="1.1" rx="0.2" fill="#d9d3c6" />
        </React.Fragment>
      ))}
      <rect x="30" y="38.9" width="5" height="2" fill="#6fa3b2" />
      <rect x="36.5" y="38.9" width="5" height="2" fill="#6fa3b2" />
      <g className="ade-tile-part-video-reel">
        <path
          d="M5.000 23.000A16.000 16.000 0 1 1 37.000 23.000A16.000 16.000 0 1 1 5.000 23.000ZM17.200 14.000A3.800 3.800 0 1 0 24.800 14.000A3.800 3.800 0 1 0 17.200 14.000ZM25.760 20.220A3.800 3.800 0 1 0 33.360 20.220A3.800 3.800 0 1 0 25.760 20.220ZM22.490 30.280A3.800 3.800 0 1 0 30.090 30.280A3.800 3.800 0 1 0 22.490 30.280ZM11.910 30.280A3.800 3.800 0 1 0 19.510 30.280A3.800 3.800 0 1 0 11.910 30.280ZM8.640 20.220A3.800 3.800 0 1 0 16.240 20.220A3.800 3.800 0 1 0 8.640 20.220ZM20.000 23.000A1.000 1.000 0 1 0 22.000 23.000A1.000 1.000 0 1 0 20.000 23.000Z"
          fill="#397C8F"
          fillRule="evenodd"
        />
        <circle cx="21" cy="23" r="15.4" fill="none" stroke="#2C6170" strokeWidth="1.2" />
        <path
          d="M18.400 23.000A2.600 2.600 0 1 1 23.600 23.000A2.600 2.600 0 1 1 18.400 23.000ZM20.000 23.000A1.000 1.000 0 1 0 22.000 23.000A1.000 1.000 0 1 0 20.000 23.000Z"
          fill="#2C6170"
          fillRule="evenodd"
        />
      </g>
    </>
  );
}

function AppKineticLayers() {
  return (
    <>
      <rect x="8" y="8" width="32" height="32" rx="8.5" fill="#bd5d34" />
      <g className="ade-tile-part-pup">
        <g transform="translate(24 24) scale(1.5) translate(-24 -23.3)">
          <path
            d="M18.4 18.6c-2.8-.2-3.9 3-3 6.8.3 1.2 1.7 1.4 2.5.5l1.5-5.6zM29.6 18.6c2.8-.2 3.9 3 3 6.8-.3 1.2-1.7 1.4-2.5.5l-1.5-5.6z"
            fill="#6E341C"
          />
          <path d="M18 23.2c0-3.6 2.7-5.7 6-5.7s6 2.1 6 5.7-2.6 5.8-6 5.8-6-2.2-6-5.8z" fill="#F6EBDD" />
          <ellipse cx="24" cy="26" rx="2.9" ry="2.1" fill="#FFFFFF" />
          <circle cx="21.6" cy="22.4" r="0.85" fill="#2B2925" />
          <circle cx="26.4" cy="22.4" r="0.85" fill="#2B2925" />
          <path d="M22.8 24.5h2.4c.3 0 .4.3.2.5l-1.4 1.1-1.4-1.1c-.2-.2-.1-.5.2-.5z" fill="#2B2925" />
        </g>
      </g>
    </>
  );
}

function ImageKineticLayers() {
  return (
    <g className="ade-tile-part-photo">
      <rect x="9.5" y="5" width="29" height="36" rx="0.8" fill="#FFFFFF" stroke="#D8D1C3" strokeWidth="0.8" />
      <rect x="12" y="7.5" width="24" height="23" fill="#DCCDEE" />
      <circle cx="30.5" cy="13" r="2.8" fill="#FFF6E2" />
      <path d="M12 30.5v-6l7-8 5.2 5.4 3.6-3.6 8.2 8v4.2z" fill="#8465A5" />
      <path d="M12 30.5v-2.6l8-4.4 7 2.6 9-2.4v6.8z" fill="#644A85" />
      <path d="M14 36.4c1-1.3 1.8-1.3 2.4 0s1.4 1 2.2-.2 1.6-1 2.3.1" stroke="#8B8679" strokeWidth="0.9" strokeLinecap="round" fill="none" />
    </g>
  );
}

function PresentationKineticLayers() {
  return (
    <g className="ade-tile-part-slide">
      <rect x="5" y="12" width="38" height="26" rx="1.5" fill="#FFFFFF" stroke="#D8D1C3" strokeWidth="0.8" />
      <rect x="9" y="16" width="13" height="2.4" rx="0.6" fill="#BD5D34" />
      <rect x="37.9" y="20.5" width="3" height="12.5" fill="#BD5D34" />
      <path d="M9 22.5h10M9 26h10M9 29.5h7" stroke="#CDC6B8" strokeWidth="1.3" strokeLinecap="round" />
      <rect x="25" y="27" width="3" height="6" fill="#E2A27F" />
      <rect x="29.3" y="24" width="3" height="9" fill="#E2A27F" />
      <rect x="33.6" y="25.5" width="3" height="7.5" fill="#E2A27F" />
    </g>
  );
}

function PaperCornerCurlOverlay({ spec }: { spec: CurlSpec }) {
  const s = 7;
  const ax = spec.x;
  const ay = spec.y - s;
  const bx = spec.x - s;
  const by = spec.y;
  const dx = spec.x - s * 0.82;
  const dy = spec.y - s * 0.82;
  const hidePoints = `${spec.x + 0.5},${spec.y - s} ${spec.x - s},${spec.y + 0.5} ${spec.x + 0.5},${spec.y + 0.5}`;
  const flapPoints = `${ax},${ay} ${bx},${by} ${dx},${dy}`;
  const inner = (
    <g
      className="ade-tile-part-curl"
      style={{ transformOrigin: `${spec.x}px ${spec.y}px` }}
    >
      <polygon points={hidePoints} fill={spec.hideColor} />
      <polygon points={flapPoints} fill={spec.flapColor} />
      <line x1={ax} y1={ay} x2={bx} y2={by} stroke="#000000" strokeOpacity="0.14" strokeWidth="0.6" />
    </g>
  );
  if (spec.rotDeg !== 0) {
    return <g transform={`rotate(${spec.rotDeg} ${spec.ox} ${spec.oy})`}>{inner}</g>;
  }
  return inner;
}

const KINETIC_INLINE_KINDS = new Set<AdeFileTileKind>([
  'folder',
  'folder-empty',
  'archive',
  'database',
  'audio',
  'video',
  'app',
  'image',
  'presentation',
]);

function renderKineticBody(kind: AdeFileTileKind, gradId: string) {
  switch (kind) {
    case 'folder':
      return <FolderKineticLayers empty={false} gradId={gradId} />;
    case 'folder-empty':
      return <FolderKineticLayers empty gradId={gradId} />;
    case 'archive':
      return <ArchiveKineticLayers />;
    case 'database':
      return <DatabaseKineticLayers />;
    case 'audio':
      return <AudioKineticLayers />;
    case 'video':
      return <VideoKineticLayers />;
    case 'app':
      return <AppKineticLayers />;
    case 'image':
      return <ImageKineticLayers />;
    case 'presentation':
      return <PresentationKineticLayers />;
    default:
      return null;
  }
}

/**
 * 1:1 Web port of Rust `file_tile_icon/{motion.rs, paint.rs, spec.rs}`:
 * - Independent grounded contact shadow scaling `(1.15, 1.30)` & softening `0.60` on hover
 * - Whole-object `-2px` lift (`180ms` enter / `140ms` leave) + strict `scale(1)` `80ms` desk-drop on press
 * - Per-kind moving crack layers: folder flap & peeking papers, hinged archive lid, lifting DB cap,
 *   straightening Polaroid & Slide, spinning cassette & film reels, head-tilting puppy, and 15-paper corner curl.
 */
export function AdeFileTileInteractive({
  kind,
  dark,
  size,
  className,
}: {
  kind: AdeFileTileKind;
  dark: boolean;
  size: number;
  className?: string;
}) {
  const gradId = `ade-fi-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const shadow = getShadowSpec(kind);
  const shadowFill = dark ? '#000000' : '#463214';
  const shadowOpacity = dark ? 0.65 : 0.17;
  const isKineticInline = KINETIC_INLINE_KINDS.has(kind);
  const curl = isKineticInline ? null : getCurlSpec(kind);
  const bodySrc = `/ade/file-tiles/body/${dark ? 'dark' : 'light'}/${kind}.svg`;

  if (isKineticInline) {
    return (
      <span
        className={className ? `ade-file-tile-wrap ${className}` : 'ade-file-tile-wrap'}
        data-tile-kind={kind}
        data-layered="true"
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <svg
          width={size}
          height={size}
          viewBox="0 0 48 48"
          fill="none"
          className="ade-file-tile-stage"
        >
          <g
            className="ade-tile-part-shadow"
            style={{ transformOrigin: `${shadow.cx}px ${shadow.cy}px` }}
          >
            <ellipse
              cx={shadow.cx}
              cy={shadow.cy}
              rx={shadow.rx}
              ry={1.8}
              fill={shadowFill}
              fillOpacity={shadowOpacity}
            />
          </g>
          <g className="ade-tile-part-obj">{renderKineticBody(kind, gradId)}</g>
        </svg>
      </span>
    );
  }

  return (
    <span
      className={className ? `ade-file-tile-wrap ${className}` : 'ade-file-tile-wrap'}
      data-tile-kind={kind}
      data-layered="true"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 48 48"
        fill="none"
        className="ade-file-tile-shadow-svg"
      >
        <g
          className="ade-tile-part-shadow"
          style={{ transformOrigin: `${shadow.cx}px ${shadow.cy}px` }}
        >
          <ellipse
            cx={shadow.cx}
            cy={shadow.cy}
            rx={shadow.rx}
            ry={1.8}
            fill={shadowFill}
            fillOpacity={shadowOpacity}
          />
        </g>
      </svg>
      <span className="ade-tile-paper-obj">
        <img
          src={bodySrc}
          alt=""
          width={size}
          height={size}
          draggable={false}
          className="ade-file-tile-body-img"
        />
        {curl && (
          <svg
            width={size}
            height={size}
            viewBox="0 0 48 48"
            fill="none"
            className="ade-file-tile-curl-svg"
          >
            <PaperCornerCurlOverlay spec={curl} />
          </svg>
        )}
      </span>
    </span>
  );
}
