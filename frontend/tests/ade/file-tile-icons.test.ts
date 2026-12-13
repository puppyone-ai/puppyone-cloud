import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  adeFileTileSrc,
  resolveAdeFileTileKind,
  type AdeFileTileKind,
} from '@/features/ade/drawer/AdeFileTileIcon';

// Exact 24 canonical Rust v1.2.3 "Objects on the Desk" kinds (`file_tile_icon/spec.rs`)
const ALL_24_TILE_KINDS: readonly AdeFileTileKind[] = [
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
];

describe('Rust v1.2.3 Objects on the Desk File Tile Icons', () => {
  it('bundles all 24 light and dark canonical SVG assets with dark shadow adaptation', () => {
    const publicDir = join(process.cwd(), 'public', 'ade', 'file-tiles');
    for (const kind of ALL_24_TILE_KINDS) {
      const lightPath = join(publicDir, 'light', `${kind}.svg`);
      const darkPath = join(publicDir, 'dark', `${kind}.svg`);
      expect(existsSync(lightPath), `missing light ${kind}.svg`).toBe(true);
      expect(existsSync(darkPath), `missing dark ${kind}.svg`).toBe(true);
      const darkSvg = readFileSync(darkPath, 'utf8');
      expect(darkSvg).not.toContain('#463214');
      if (kind === 'code') {
        expect(darkSvg).toContain('data-role="code-sheet"');
        expect(darkSvg).toContain('stroke="#4a4844"');
      }
    }
  });

  it('classifies folders (populated vs empty) and all 24 semantic file kinds matching Rust', () => {
    expect(resolveAdeFileTileKind({ name: 'docs', type: 'folder', childrenCount: 3 })).toBe('folder');
    expect(resolveAdeFileTileKind({ name: 'empty', type: 'folder', childrenCount: 0 })).toBe(
      'folder-empty',
    );
    expect(resolveAdeFileTileKind({ name: 'demo.puppyoneapp', type: 'file' })).toBe('app');
    expect(resolveAdeFileTileKind({ name: 'map.contextmap', type: 'file' })).toBe('context-map');
    expect(resolveAdeFileTileKind({ name: 'flow.puppyflow', type: 'file' })).toBe('workflow');
    expect(resolveAdeFileTileKind({ name: 'board.excalidraw', type: 'file' })).toBe('whiteboard');
    expect(resolveAdeFileTileKind({ name: 'README.md', type: 'markdown' })).toBe('markdown');
    expect(resolveAdeFileTileKind({ name: 'config.json', type: 'json' })).toBe('json');
    expect(resolveAdeFileTileKind({ name: 'index.html', type: 'file' })).toBe('html');
    expect(resolveAdeFileTileKind({ name: 'spec.pdf', type: 'file' })).toBe('pdf');
    expect(resolveAdeFileTileKind({ name: 'contract.docx', type: 'file' })).toBe('word');
    expect(resolveAdeFileTileKind({ name: 'budget.xlsx', type: 'file' })).toBe('excel');
    expect(resolveAdeFileTileKind({ name: 'sales.csv', type: 'file' })).toBe('spreadsheet');
    expect(resolveAdeFileTileKind({ name: 'deck.pptx', type: 'file' })).toBe('presentation');
    expect(resolveAdeFileTileKind({ name: 'app.sqlite', type: 'file' })).toBe('database');
    expect(resolveAdeFileTileKind({ name: 'main.rs', type: 'file' })).toBe('code');
    expect(resolveAdeFileTileKind({ name: 'photo.png', type: 'file' })).toBe('image');
    expect(resolveAdeFileTileKind({ name: 'track.mp3', type: 'file' })).toBe('audio');
    expect(resolveAdeFileTileKind({ name: 'demo.mp4', type: 'file' })).toBe('video');
    expect(resolveAdeFileTileKind({ name: 'bundle.zip', type: 'file' })).toBe('archive');
    expect(resolveAdeFileTileKind({ name: 'memo.rtf', type: 'file' })).toBe('document');
    expect(resolveAdeFileTileKind({ name: 'notes.txt', type: 'file' })).toBe('text');
    expect(resolveAdeFileTileKind({ name: 'installer.dmg', type: 'file' })).toBe('binary');
    expect(resolveAdeFileTileKind({ name: 'mystery.unknownext', type: 'file' })).toBe('file');

    expect(adeFileTileSrc('markdown', false)).toBe('/ade/file-tiles/light/markdown.svg');
    expect(adeFileTileSrc('markdown', true)).toBe('/ade/file-tiles/dark/markdown.svg');
  });
});
