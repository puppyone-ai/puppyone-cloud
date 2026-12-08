'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { Background, Controls, ReactFlow, type Edge, type Node } from '@xyflow/react';
import { Code2, Database, Download, Eye, GitBranch, Layers, PenTool } from 'lucide-react';
import { AdeLoadingArea } from '../loading/AdeLoadingMark';
import { useWorkspaceFiles } from '@/lib/hooks/useWorkspaceFiles';
import { useAdeI18n, adeT } from '../i18n';

export type AdeCustomViewerKind =
  | 'excalidraw'
  | 'contextmap'
  | 'puppyflow'
  | 'database'
  | 'puppyoneapp';

export function resolveAdeCustomViewerKind(fileName: string): AdeCustomViewerKind | null {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.excalidraw')) return 'excalidraw';
  if (lower.endsWith('.contextmap')) return 'contextmap';
  if (lower.endsWith('.puppyflow')) return 'puppyflow';
  if (lower.endsWith('.puppyoneapp')) return 'puppyoneapp';
  if (
    lower.endsWith('.sqlite') ||
    lower.endsWith('.sqlite3') ||
    lower.endsWith('.db') ||
    lower.endsWith('.duckdb')
  ) {
    return 'database';
  }
  return null;
}

interface ExcalidrawElement {
  id?: string;
  type?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  text?: string;
  strokeColor?: string;
  backgroundColor?: string;
  points?: [number, number][];
}

function ExcalidrawSvgScene({ rawJson }: { rawJson: string }) {
  const { t } = useAdeI18n();
  const scene = useMemo(() => {
    try {
      const parsed = JSON.parse(rawJson) as { elements?: ExcalidrawElement[] };
      const elements = Array.isArray(parsed?.elements) ? parsed.elements : [];
      if (elements.length === 0) return null;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const el of elements) {
        const x = el.x ?? 0;
        const y = el.y ?? 0;
        const w = Math.abs(el.width ?? 80);
        const h = Math.abs(el.height ?? 40);
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x + w);
        maxY = Math.max(maxY, y + h);
      }
      const pad = 28;
      return {
        elements,
        viewBox: `${minX - pad} ${minY - pad} ${Math.max(240, maxX - minX + pad * 2)} ${Math.max(160, maxY - minY + pad * 2)}`,
      };
    } catch {
      return null;
    }
  }, [rawJson]);

  if (!scene) {
    return <div className="ade-drawer-empty">{t('dr.badExcalidraw')}</div>;
  }

  return (
    <div className="ade-custom-viewer-canvas">
      <svg viewBox={scene.viewBox} className="ade-excalidraw-svg" role="img" aria-label={t('dr.whiteboard')}>
        {scene.elements.map((el, idx) => {
          const key = el.id ?? String(idx);
          const x = el.x ?? 0;
          const y = el.y ?? 0;
          const w = Math.abs(el.width ?? 80);
          const h = Math.abs(el.height ?? 40);
          const stroke = el.strokeColor && el.strokeColor !== 'transparent' ? el.strokeColor : 'var(--po-text)';
          const fill = el.backgroundColor && el.backgroundColor !== 'transparent' ? el.backgroundColor : 'none';
          if (el.type === 'ellipse') {
            return <ellipse key={key} cx={x + w / 2} cy={y + h / 2} rx={w / 2} ry={h / 2} stroke={stroke} fill={fill} strokeWidth={1.6} />;
          }
          if (el.type === 'diamond') {
            const pts = `${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}`;
            return <polygon key={key} points={pts} stroke={stroke} fill={fill} strokeWidth={1.6} />;
          }
          if (el.type === 'text') {
            return (
              <text key={key} x={x} y={y + 16} fill={stroke} fontSize={14} fontFamily="var(--po-font-sans)">
                {el.text ?? ''}
              </text>
            );
          }
          if ((el.type === 'line' || el.type === 'arrow') && Array.isArray(el.points) && el.points.length >= 2) {
            const d = el.points.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${x + px} ${y + py}`).join(' ');
            return <path key={key} d={d} stroke={stroke} fill="none" strokeWidth={1.6} />;
          }
          return <rect key={key} x={x} y={y} width={w} height={h} rx={6} stroke={stroke} fill={fill} strokeWidth={1.6} />;
        })}
      </svg>
    </div>
  );
}

function ContextMapGraph({ rawJson }: { rawJson: string }) {
  const { t } = useAdeI18n();
  const graph = useMemo(() => {
    try {
      const parsed = JSON.parse(rawJson) as {
        nodes?: Array<{ id: string; label?: string; name?: string; position?: { x: number; y: number }; data?: { label?: string } }>;
        edges?: Array<{ id?: string; source: string; target: string; label?: string }>;
      };
      const rawNodes = Array.isArray(parsed?.nodes) ? parsed.nodes : [];
      const rawEdges = Array.isArray(parsed?.edges) ? parsed.edges : [];
      const nodes: Node[] = rawNodes.map((n, idx) => ({
        id: String(n.id ?? idx),
        position: n.position ?? { x: (idx % 3) * 210 + 30, y: Math.floor(idx / 3) * 110 + 30 },
        data: { label: n.data?.label || n.label || n.name || String(n.id) },
      }));
      const edges: Edge[] = rawEdges.map((e, idx) => ({
        id: e.id ?? `e_${idx}`,
        source: String(e.source),
        target: String(e.target),
        label: e.label,
      }));
      return { nodes, edges };
    } catch {
      return null;
    }
  }, [rawJson]);

  if (!graph || graph.nodes.length === 0) {
    return <div className="ade-drawer-empty">{t('dr.noNodes')}</div>;
  }

  return (
    <div className="ade-custom-viewer-flow">
      <ReactFlow nodes={graph.nodes} edges={graph.edges} fitView nodesDraggable={false} nodesConnectable={false}>
        <Background />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}

function PuppyFlowPreview({ rawJson }: { rawJson: string }) {
  const { t } = useAdeI18n();
  const parsed = useMemo(() => {
    try {
      const obj = JSON.parse(rawJson) as {
        name?: string;
        description?: string;
        steps?: Array<{ id?: string; name?: string; type?: string; description?: string }>;
        nodes?: Array<{ id?: string; label?: string; type?: string }>;
      };
      let steps: Array<{ id?: string; name?: string; type?: string; description?: string }> = [];
      if (Array.isArray(obj.steps)) {
        steps = obj.steps;
      } else if (Array.isArray(obj.nodes)) {
        steps = obj.nodes.map(n => ({ id: n.id, name: n.label, type: n.type }));
      }
      return { name: obj.name || adeT('dr.workflow'), description: obj.description, steps };
    } catch {
      return null;
    }
  }, [rawJson]);

  if (!parsed) return <div className="ade-drawer-empty">{t('dr.badFlow')}</div>;

  return (
    <div className="ade-custom-viewer-cards">
      <div className="ade-custom-viewer-title-row">
        <GitBranch size={15} />
        <strong>{parsed.name}</strong>
      </div>
      {parsed.description && <p className="ade-custom-viewer-desc">{parsed.description}</p>}
      <div className="ade-flow-step-list">
        {parsed.steps.length === 0 ? (
          <div className="ade-drawer-empty">{t('dr.noSteps')}</div>
        ) : (
          parsed.steps.map((step, idx) => (
            <div key={step.id ?? idx} className="ade-flow-step-card">
              <span className="ade-flow-step-idx">{idx + 1}</span>
              <div className="ade-flow-step-meta">
                <div className="ade-flow-step-name">{step.name || step.id || `Step ${idx + 1}`}</div>
                {step.type && <span className="ade-flow-step-type">{step.type}</span>}
                {step.description && <div className="ade-flow-step-desc">{step.description}</div>}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function PuppyOneAppPreview({ rawJson }: { rawJson: string }) {
  const { t } = useAdeI18n();
  const app = useMemo(() => {
    try {
      return JSON.parse(rawJson) as {
        name?: string;
        version?: string;
        description?: string;
        entry?: string;
        html?: string;
        permissions?: string[];
      };
    } catch {
      return null;
    }
  }, [rawJson]);

  if (!app) return <div className="ade-drawer-empty">{t('dr.badApp')}</div>;

  return (
    <div className="ade-custom-viewer-cards">
      <div className="ade-custom-viewer-title-row">
        <Layers size={15} />
        <strong>{app.name || 'PuppyOne App'}</strong>
        {app.version && <span className="ade-flow-step-type">v{app.version}</span>}
      </div>
      {app.description && <p className="ade-custom-viewer-desc">{app.description}</p>}
      {app.entry && (
        <div className="ade-db-meta-row">
          <span>{t('dr.entry')}</span>
          <code>{app.entry}</code>
        </div>
      )}
      {Array.isArray(app.permissions) && app.permissions.length > 0 && (
        <div className="ade-db-meta-row">
          <span>{t('dr.permissions')}</span>
          <span>{app.permissions.join(', ')}</span>
        </div>
      )}
      {app.html && (
        <iframe
          title={app.name || t('dr.appPreview')}
          sandbox="allow-scripts"
          srcDoc={app.html}
          className="ade-app-preview-iframe"
        />
      )}
    </div>
  );
}

function DatabaseBinaryInspector({
  projectId,
  filePath,
  nodeName,
}: {
  projectId: string;
  filePath: string;
  nodeName: string;
}) {
  const { t } = useAdeI18n();
  const { files } = useWorkspaceFiles();
  const [info, setInfo] = useState<{
    engine: string;
    sizeBytes: number;
    pageSize?: number;
    tables: string[];
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    void files
      .fetchRawBlob(projectId, filePath, { signal: ctrl.signal })
      .then(async blob => {
        if (ctrl.signal.aborted) return;
        const headBuf = await blob.slice(0, Math.min(blob.size, 262_144)).arrayBuffer();
        const bytes = new Uint8Array(headBuf);
        const headerStr = new TextDecoder('latin1').decode(bytes.subarray(0, 16));
        const isSqlite = headerStr.startsWith('SQLite format 3');
        const isDuck = headerStr.includes('DUCK') || nodeName.toLowerCase().endsWith('.duckdb');
        let pageSize: number | undefined;
        if (isSqlite && bytes.length >= 18) {
          const rawPs = (bytes[16] << 8) | bytes[17];
          pageSize = rawPs === 1 ? 65536 : rawPs;
        }
        const scanText = new TextDecoder('latin1').decode(bytes);
        const tableMatches = scanText.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z0-9_.-]+)["`\]]?/gi) ?? [];
        const tables = [...new Set(tableMatches.map(m => m.replace(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/i, '').replace(/["`[\]]/g, '')))].slice(0, 40);
        let engine = adeT('dr.dbFile');
        if (isSqlite) engine = 'SQLite 3';
        else if (isDuck) engine = 'DuckDB';
        setInfo({
          engine,
          sizeBytes: blob.size,
          pageSize,
          tables,
        });
      })
      .catch(err => {
        if (!ctrl.signal.aborted) {
          setError(err instanceof Error ? err.message : adeT('dr.inspectDbFailed'));
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [filePath, files, nodeName, projectId]);

  if (loading) {
    return (
      <div className="ade-drawer-empty">
        <AdeLoadingArea label={t('dr.inspectingDb')} size="sm" />
      </div>
    );
  }
  if (error || !info) {
    return <div className="ade-drawer-empty">{error || t('dr.inspectDbFailed')}</div>;
  }

  return (
    <div className="ade-custom-viewer-cards">
      <div className="ade-custom-viewer-title-row">
        <Database size={15} />
        <strong>{nodeName}</strong>
        <span className="ade-flow-step-type">{info.engine}</span>
      </div>
      <div className="ade-db-meta-row">
        <span>{t('dr.fileSize')}</span>
        <span>{Math.max(1, Math.round(info.sizeBytes / 1024))} KB</span>
      </div>
      {info.pageSize && (
        <div className="ade-db-meta-row">
          <span>{t('dr.pageSize')}</span>
          <span>{info.pageSize} bytes</span>
        </div>
      )}
      <div className="ade-db-schema-section">
        <div className="ade-db-schema-heading">Detected tables ({info.tables.length})</div>
        {info.tables.length === 0 ? (
          <div className="ade-db-schema-empty">{t('dr.noDdl')}</div>
        ) : (
          <div className="ade-db-table-chips">
            {info.tables.map(t => (
              <span key={t} className="ade-db-table-chip">
                {t}
              </span>
            ))}
          </div>
        )}
      </div>
      <button
        type="button"
        className="ade-btn ade-btn-secondary"
        onClick={() => void files.downloadNode(projectId, filePath)}
      >
        <Download size={13} />
        <span>{t('dr.downloadDb')}</span>
      </button>
    </div>
  );
}

export function AdeCustomFileViewer({
  kind,
  projectId,
  filePath,
  nodeName,
  textContent,
  editable,
  onTextChange,
}: {
  kind: AdeCustomViewerKind;
  projectId: string;
  filePath: string;
  nodeName: string;
  textContent: string;
  editable: boolean;
  onTextChange: (next: string) => void;
}) {
  const { t } = useAdeI18n();
  const [viewMode, setViewMode] = useState<'visual' | 'source'>('visual');

  if (kind === 'database') {
    return <DatabaseBinaryInspector projectId={projectId} filePath={filePath} nodeName={nodeName} />;
  }

  return (
    <div className="ade-custom-viewer-root">
      <div className="ade-custom-viewer-bar">
        <span className="ade-custom-viewer-badge">
          {kind === 'excalidraw' && <PenTool size={12} />}
          {kind === 'contextmap' && <Layers size={12} />}
          {kind === 'puppyflow' && <GitBranch size={12} />}
          {kind === 'puppyoneapp' && <Layers size={12} />}
          <span>{kind}</span>
        </span>
        <div className="ade-segmented-mini">
          <button
            type="button"
            className="ade-segmented-mini-btn"
            data-active={viewMode === 'visual' ? 'true' : 'false'}
            onClick={() => setViewMode('visual')}
          >
            <Eye size={12} />
            <span>{t('dr.preview')}</span>
          </button>
          <button
            type="button"
            className="ade-segmented-mini-btn"
            data-active={viewMode === 'source' ? 'true' : 'false'}
            onClick={() => setViewMode('source')}
          >
            <Code2 size={12} />
            <span>{t('dr.source')}</span>
          </button>
        </div>
      </div>

      {viewMode === 'source' ? (
        <textarea
          className="ade-custom-source-textarea"
          value={textContent}
          readOnly={!editable}
          onChange={e => onTextChange(e.target.value)}
        />
      ) : (
        <>
          {kind === 'excalidraw' && <ExcalidrawSvgScene rawJson={textContent} />}
          {kind === 'contextmap' && <ContextMapGraph rawJson={textContent} />}
          {kind === 'puppyflow' && <PuppyFlowPreview rawJson={textContent} />}
          {kind === 'puppyoneapp' && <PuppyOneAppPreview rawJson={textContent} />}
        </>
      )}
    </div>
  );
}
