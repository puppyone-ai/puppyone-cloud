'use client';

import React from 'react';
import { resolveFormat } from '@/lib/fileFormats';
import { AdeFileTileInteractive, type AdeFileTileKind } from './AdeFileTileInteractive';

export type { AdeFileTileKind };

const VALID_TILE_KINDS = new Set<AdeFileTileKind>([
  'folder',
  'folder-empty',
  'app',
  'context-map',
  'workflow',
  'whiteboard',
  'markdown',
  'json',
  'html',
  'pdf',
  'word',
  'excel',
  'spreadsheet',
  'presentation',
  'database',
  'code',
  'image',
  'audio',
  'video',
  'archive',
  'document',
  'text',
  'binary',
  'file',
]);

const EXT_TO_TILE_KIND: Record<string, AdeFileTileKind> = {
  // Dedicated PuppyOne semantic kinds
  puppyoneapp: 'app',
  contextmap: 'context-map',
  puppyflow: 'workflow',
  excalidraw: 'whiteboard',
  // Office & Documents
  doc: 'word',
  docx: 'word',
  odt: 'word',
  pages: 'word',
  xls: 'excel',
  xlsx: 'excel',
  xlsm: 'excel',
  ods: 'excel',
  numbers: 'excel',
  csv: 'spreadsheet',
  tsv: 'spreadsheet',
  ppt: 'presentation',
  pptx: 'presentation',
  odp: 'presentation',
  key: 'presentation',
  pdf: 'pdf',
  rtf: 'document',
  // Databases
  db: 'database',
  sqlite: 'database',
  sqlite3: 'database',
  duckdb: 'database',
  parquet: 'database',
  sql: 'database',
  // Markdown & Text
  md: 'markdown',
  mdx: 'markdown',
  markdown: 'markdown',
  txt: 'text',
  log: 'text',
  // Web & Structured Data
  html: 'html',
  htm: 'html',
  xhtml: 'html',
  json: 'json',
  jsonl: 'json',
  ndjson: 'json',
  jsonc: 'json',
  // Media
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  svg: 'image',
  avif: 'image',
  heic: 'image',
  bmp: 'image',
  ico: 'image',
  mp3: 'audio',
  wav: 'audio',
  m4a: 'audio',
  aac: 'audio',
  flac: 'audio',
  ogg: 'audio',
  opus: 'audio',
  mp4: 'video',
  mov: 'video',
  webm: 'video',
  avi: 'video',
  mkv: 'video',
  m4v: 'video',
  // Archives & Binaries
  zip: 'archive',
  rar: 'archive',
  '7z': 'archive',
  tar: 'archive',
  gz: 'archive',
  tgz: 'archive',
  bz2: 'archive',
  xz: 'archive',
  exe: 'binary',
  dll: 'binary',
  dylib: 'binary',
  so: 'binary',
  bin: 'binary',
  wasm: 'binary',
  dmg: 'binary',
};

const FORMAT_VIEWER_TO_KIND: Record<string, AdeFileTileKind> = {
  'markdown-editor': 'markdown',
  'html-artifact': 'html',
  'image-preview': 'image',
  'audio-preview': 'audio',
  'video-preview': 'video',
  'pdf-preview': 'pdf',
  'csv-table': 'spreadsheet',
};

const FORMAT_CATEGORY_TO_KIND: Record<string, AdeFileTileKind> = {
  markdown: 'markdown',
  image: 'image',
  audio: 'audio',
  video: 'video',
  archive: 'archive',
  document: 'document',
  binary: 'binary',
  text: 'text',
  code: 'code',
  data: 'code',
};

function extractExt(name: string): string | null {
  const trimmed = name.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) return null;
  return trimmed.slice(dot + 1).toLowerCase();
}

/**
 * Classifies a workspace node into one of PuppyOne's 24 canonical v1.2.3
 * "Objects on the Desk" tactile icon kinds (matching Rust `file_tile_icon/spec.rs`).
 */
export function resolveAdeFileTileKind(input: {
  name: string;
  type?: string | null;
  mimeType?: string | null;
  childrenCount?: number | null;
}): AdeFileTileKind {
  if (input.type === 'folder') {
    return input.childrenCount === 0 ? 'folder-empty' : 'folder';
  }
  const ext = extractExt(input.name);
  if (ext && EXT_TO_TILE_KIND[ext]) {
    return EXT_TO_TILE_KIND[ext];
  }
  const format = resolveFormat({ name: input.name, mimeType: input.mimeType });
  if (format.id !== 'unknown') {
    if (format.id === 'json' || format.id === 'jsonl') return 'json';
    if (FORMAT_VIEWER_TO_KIND[format.defaultViewer]) return FORMAT_VIEWER_TO_KIND[format.defaultViewer];
    if (FORMAT_CATEGORY_TO_KIND[format.category]) return FORMAT_CATEGORY_TO_KIND[format.category];
  }
  if (input.type && VALID_TILE_KINDS.has(input.type as AdeFileTileKind)) {
    return input.type as AdeFileTileKind;
  }
  return 'file';
}

export function adeFileTileSrc(kind: AdeFileTileKind, dark: boolean): string {
  return `/ade/file-tiles/${dark ? 'dark' : 'light'}/${kind}.svg`;
}

/**
 * Exact Web port of Rust `FileTileIcon` (`assets/library/file-tiles/*.svg`):
 * - `48×48` in ADE Icons Grid with detached grounded shadow, per-kind tactile hover lift,
 *   and strict `scale(1)` desk-drop press physics (matching Rust `8cf6547ee`).
 * - `18×18` in ADE List / Outline view.
 */
export function AdeFileTileIcon({
  name,
  type,
  mimeType,
  childrenCount,
  dark,
  size = 48,
  className,
}: {
  name: string;
  type?: string | null;
  mimeType?: string | null;
  childrenCount?: number | null;
  dark: boolean;
  size?: number;
  className?: string;
}) {
  const kind = resolveAdeFileTileKind({ name, type, mimeType, childrenCount });
  const large = size >= 32;
  if (!large) {
    return (
      <img
        src={adeFileTileSrc(kind, dark)}
        alt=""
        aria-hidden="true"
        width={size}
        height={size}
        draggable={false}
        data-tile-kind={kind}
        className={className ? `ade-file-tile-svg ${className}` : 'ade-file-tile-svg'}
        style={{ width: size, height: size, flexShrink: 0 }}
      />
    );
  }
  return (
    <AdeFileTileInteractive kind={kind} dark={dark} size={size} className={className} />
  );
}
