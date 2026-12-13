'use client';

import React, { useCallback, useRef, useState } from 'react';
import { Maximize2, ZoomIn, ZoomOut } from 'lucide-react';
import { useFilePreviewUrl } from '@/components/editors/useFilePreviewUrl';
import { PageLoading } from '@/components/loading';

interface ImagePreviewProps {
  projectId: string;
  filePath: string;
  pathBytes?: string;
  nodeName: string;
}

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 16;

function clampZoom(z: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(z * 100) / 100));
}

/**
 * Renders any `category: 'image'` file via blob URL with interactive zoom
 * (10%–1600%, Fit / 100%, wheel zoom) and click-drag panning.
 */
export function ImagePreview({ projectId, filePath, pathBytes, nodeName }: ImagePreviewProps) {
  const { url: blobUrl, error } = useFilePreviewUrl(projectId, filePath, 'blob', pathBytes);

  if (error) {
    return (
      <div
        style={{
          flex: 1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--po-danger)',
        }}
      >
        Failed to load image: {error}
      </div>
    );
  }

  if (!blobUrl) {
    return <PageLoading variant="fill" />;
  }

  return <ImagePreviewSurface src={blobUrl} nodeName={nodeName} />;
}

/** Image surface shared by full files and bounded share previews. */
export function ImagePreviewSurface({ src, nodeName }: { src: string; nodeName: string }) {
  const [zoom, setZoom] = useState<number | null>(null); // null = Fit
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragOriginRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);

  const stepZoom = useCallback((factor: number) => {
    setZoom(prev => clampZoom((prev ?? 1) * factor));
  }, []);

  const resetFit = useCallback(() => {
    setZoom(null);
    setPan({ x: 0, y: 0 });
  }, []);

  const handleWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if (!e.ctrlKey && !e.metaKey && zoom === null) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    setZoom(prev => clampZoom((prev ?? 1) * factor));
  }, [zoom]);

  const handlePointerDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (zoom === null) return;
      e.preventDefault();
      setDragging(true);
      dragOriginRef.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
    },
    [pan.x, pan.y, zoom],
  );

  const handlePointerMove = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const origin = dragOriginRef.current;
    if (!origin) return;
    setPan({ x: origin.panX + (e.clientX - origin.x), y: origin.panY + (e.clientY - origin.y) });
  }, []);

  const handlePointerUp = useCallback(() => {
    dragOriginRef.current = null;
    setDragging(false);
  }, []);

  const isFit = zoom === null;
  const zoomLabel = isFit ? 'Fit' : `${Math.round(zoom * 100)}%`;
  let surfaceCursor = 'grab';
  if (isFit) surfaceCursor = 'default';
  else if (dragging) surfaceCursor = 'grabbing';

  return (
    <div
      style={{
        flex: 1,
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        background: 'var(--po-editor-bg)',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          padding: '6px 12px',
          borderBottom: '1px solid var(--po-divider)',
          fontSize: 12,
          color: 'var(--po-text-subtle)',
          flexShrink: 0,
        }}
      >
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {nodeName}
        </span>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <button
            type="button"
            aria-label="Zoom out"
            onClick={() => stepZoom(1 / 1.25)}
            style={{
              height: 24,
              width: 24,
              borderRadius: 5,
              border: '1px solid var(--po-border-subtle)',
              background: 'var(--po-panel)',
              color: 'var(--po-text-muted)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <ZoomOut size={13} />
          </button>
          <span style={{ minWidth: 42, textAlign: 'center', fontVariantNumeric: 'tabular-nums' }}>
            {zoomLabel}
          </span>
          <button
            type="button"
            aria-label="Zoom in"
            onClick={() => stepZoom(1.25)}
            style={{
              height: 24,
              width: 24,
              borderRadius: 5,
              border: '1px solid var(--po-border-subtle)',
              background: 'var(--po-panel)',
              color: 'var(--po-text-muted)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <ZoomIn size={13} />
          </button>
          <button
            type="button"
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
            style={{
              height: 24,
              padding: '0 7px',
              borderRadius: 5,
              border: '1px solid var(--po-border-subtle)',
              background: zoom === 1 ? 'var(--po-selected)' : 'var(--po-panel)',
              color: 'var(--po-text)',
              fontSize: 11,
            }}
          >
            100%
          </button>
          <button
            type="button"
            aria-label="Fit image"
            onClick={resetFit}
            style={{
              height: 24,
              padding: '0 7px',
              borderRadius: 5,
              border: '1px solid var(--po-border-subtle)',
              background: isFit ? 'var(--po-selected)' : 'var(--po-panel)',
              color: 'var(--po-text)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 11,
            }}
          >
            <Maximize2 size={11} />
            <span>Fit</span>
          </button>
        </div>
      </div>

      <div
        onWheel={handleWheel}
        onMouseDown={handlePointerDown}
        onMouseMove={handlePointerMove}
        onMouseUp={handlePointerUp}
        onMouseLeave={handlePointerUp}
        style={{
          flex: 1,
          minHeight: 0,
          overflow: 'hidden',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 16,
          boxSizing: 'border-box',
          cursor: surfaceCursor,
          userSelect: 'none',
        }}
      >
        <img
          src={src}
          alt={nodeName}
          draggable={false}
          style={
            isFit
              ? {
                  maxWidth: '100%',
                  maxHeight: '100%',
                  objectFit: 'contain',
                  borderRadius: 8,
                }
              : {
                  transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                  transformOrigin: 'center center',
                  maxWidth: 'none',
                  maxHeight: 'none',
                  borderRadius: 4,
                }
          }
        />
      </div>
    </div>
  );
}

export default ImagePreview;
