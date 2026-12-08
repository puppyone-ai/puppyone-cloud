'use client';

import React, { useMemo, useState } from 'react';
import { Check, Copy, GitBranch } from 'lucide-react';
import { useAdeI18n } from '../i18n';

interface ParsedEdge {
  from: string;
  to: string;
  label?: string;
}

interface ParsedNode {
  id: string;
  label: string;
}

function parseLabelToken(raw: string): { id: string; label: string } {
  const trimmed = raw.trim();
  const bracketMatch = /^([A-Za-z0-9_-]+)\s*(?:\[\s*"?([^"\]]+)"?\s*\]|\(\s*"?([^")]+)"?\s*\)|\{\s*"?([^"}]+)"?\s*\})$/.exec(
    trimmed,
  );
  if (bracketMatch) {
    const id = bracketMatch[1]!;
    const label = (bracketMatch[2] || bracketMatch[3] || bracketMatch[4] || id).trim();
    return { id, label };
  }
  const cleanId = trimmed.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'node';
  return { id: cleanId, label: trimmed.replace(/^["']|["']$/g, '').slice(0, 48) || cleanId };
}

function parseMermaidGraph(code: string): {
  direction: 'LR' | 'TD';
  nodes: ParsedNode[];
  edges: ParsedEdge[];
} | null {
  const lines = code
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('%%'));
  if (lines.length === 0) return null;
  const header = lines[0]!.toLowerCase();
  const isGraph =
    header.startsWith('flowchart') ||
    header.startsWith('graph') ||
    header.startsWith('statediagram') ||
    header.startsWith('sequencediagram');
  if (!isGraph) return null;
  const direction: 'LR' | 'TD' = /\b(lr|rl)\b/i.test(header) ? 'LR' : 'TD';
  const nodeMap = new Map<string, ParsedNode>();
  const edges: ParsedEdge[] = [];

  const register = (raw: string): string => {
    const parsed = parseLabelToken(raw);
    const existing = nodeMap.get(parsed.id);
    if (!existing || existing.label === existing.id) {
      nodeMap.set(parsed.id, parsed);
    }
    return parsed.id;
  };

  for (const line of lines.slice(1)) {
    const edgeMatch =
      /^(.+?)\s*(?:--+>?|==+>?|\.-+>?|->>?|-->>?)\s*(?:\|([^|]+)\|)?\s*(.+?)(?::\s*(.+))?$/.exec(line);
    if (edgeMatch) {
      const from = register(edgeMatch[1]!);
      const to = register(edgeMatch[3]!);
      const label = (edgeMatch[2] || edgeMatch[4] || '').trim() || undefined;
      edges.push({ from, to, label });
    }
  }

  const nodes = [...nodeMap.values()];
  if (nodes.length === 0) return null;
  return { direction, nodes, edges };
}

function layoutMermaidNodes(
  nodes: readonly ParsedNode[],
  edges: readonly ParsedEdge[],
  direction: 'LR' | 'TD',
) {
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of edges) {
    adj.get(e.from)?.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }
  const layer = new Map<string, number>();
  const queue = nodes.filter(n => (inDegree.get(n.id) ?? 0) === 0).map(n => n.id);
  if (queue.length === 0 && nodes[0]) queue.push(nodes[0].id);
  for (const id of queue) layer.set(id, 0);

  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++]!;
    const curLayer = layer.get(cur) ?? 0;
    for (const next of adj.get(cur) ?? []) {
      if (!layer.has(next)) {
        layer.set(next, curLayer + 1);
        queue.push(next);
      }
    }
  }
  for (const n of nodes) {
    if (!layer.has(n.id)) layer.set(n.id, 0);
  }

  const buckets = new Map<number, ParsedNode[]>();
  for (const n of nodes) {
    const l = layer.get(n.id) ?? 0;
    const list = buckets.get(l) ?? [];
    list.push(n);
    buckets.set(l, list);
  }

  const nodeW = 148;
  const nodeH = 38;
  const gapX = 56;
  const gapY = 44;
  const positions = new Map<string, { x: number; y: number; w: number; h: number }>();
  let maxX = 200;
  let maxY = 100;

  for (const [l, list] of buckets.entries()) {
    list.forEach((n, idx) => {
      const x = direction === 'LR' ? 24 + l * (nodeW + gapX) : 24 + idx * (nodeW + gapX);
      const y = direction === 'LR' ? 24 + idx * (nodeH + gapY) : 24 + l * (nodeH + gapY);
      positions.set(n.id, { x, y, w: nodeW, h: nodeH });
      maxX = Math.max(maxX, x + nodeW + 24);
      maxY = Math.max(maxY, y + nodeH + 24);
    });
  }

  return { positions, width: maxX, height: maxY };
}

/**
 * Pure zero-CDN SVG Mermaid diagram card (matching Rust `markdown/mermaid.rs`):
 * renders flowcharts/graphs/sequence/state diagrams as themed SVG with View source & Copy.
 */
export function AdeMermaidCard({ code }: { code: string }) {
  const { t } = useAdeI18n();
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);

  const parsed = useMemo(() => parseMermaidGraph(code), [code]);
  const layout = useMemo(
    () => (parsed ? layoutMermaidNodes(parsed.nodes, parsed.edges, parsed.direction) : null),
    [parsed],
  );

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="ade-artifact-card ade-mermaid-card">
      <div className="ade-artifact-header">
        <div className="ade-artifact-title-group">
          <span className="ade-artifact-kind-icon">
            <GitBranch size={13} strokeWidth={1.8} />
          </span>
          <span className="ade-artifact-title">Diagram</span>
          <span className="ade-artifact-badge">MERMAID</span>
        </div>
        <div className="ade-artifact-actions">
          {layout && (
            <button
              type="button"
              className="ade-artifact-btn"
              onClick={() => setShowSource(prev => !prev)}
            >
              <span>{showSource ? t('card.diagram') : t('card.viewSource')}</span>
            </button>
          )}
          <button
            type="button"
            className="ade-artifact-copy-btn"
            aria-label={copied ? t('copied') : t('card.copyDiagram')}
            title={copied ? t('copied') : t('copy')}
            onClick={handleCopy}
          >
            {copied ? <Check size={12} strokeWidth={2} /> : <Copy size={12} strokeWidth={1.8} />}
          </button>
        </div>
      </div>

      {showSource || !parsed || !layout ? (
        <pre className="ade-artifact-source">
          <code>{code}</code>
        </pre>
      ) : (
        <div className="ade-mermaid-stage">
          <svg
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            width={layout.width}
            height={layout.height}
            role="img"
            aria-label={t('card.mermaid')}
            className="ade-mermaid-svg"
          >
            <defs>
              <marker
                id="ade-mermaid-arrow"
                markerWidth="8"
                markerHeight="6"
                refX="7"
                refY="3"
                orient="auto"
              >
                <path d="M0,0 L8,3 L0,6 Z" fill="var(--po-text-muted)" />
              </marker>
            </defs>
            {parsed.edges.map((edge, idx) => {
              const src = layout.positions.get(edge.from);
              const dst = layout.positions.get(edge.to);
              if (!src || !dst) return null;
              const x1 = parsed.direction === 'LR' ? src.x + src.w : src.x + src.w / 2;
              const y1 = parsed.direction === 'LR' ? src.y + src.h / 2 : src.y + src.h;
              const x2 = parsed.direction === 'LR' ? dst.x : dst.x + dst.w / 2;
              const y2 = parsed.direction === 'LR' ? dst.y + dst.h / 2 : dst.y;
              const mx = (x1 + x2) / 2;
              const my = (y1 + y2) / 2;
              return (
                <g key={`${edge.from}-${edge.to}-${idx}`}>
                  <line
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke="var(--po-text-muted)"
                    strokeWidth={1.4}
                    markerEnd="url(#ade-mermaid-arrow)"
                  />
                  {edge.label && (
                    <text
                      x={mx}
                      y={my - 4}
                      textAnchor="middle"
                      fontSize="10.5"
                      fill="var(--po-text-muted)"
                    >
                      {edge.label.slice(0, 26)}
                    </text>
                  )}
                </g>
              );
            })}
            {parsed.nodes.map(node => {
              const pos = layout.positions.get(node.id);
              if (!pos) return null;
              return (
                <g key={node.id}>
                  <rect
                    x={pos.x}
                    y={pos.y}
                    width={pos.w}
                    height={pos.h}
                    rx={8}
                    fill="var(--po-surface)"
                    stroke="var(--po-border)"
                    strokeWidth={1.2}
                  />
                  <text
                    x={pos.x + pos.w / 2}
                    y={pos.y + pos.h / 2 + 4}
                    textAnchor="middle"
                    fontSize="12"
                    fontWeight="500"
                    fill="var(--po-text)"
                  >
                    {node.label.slice(0, 22)}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      )}
    </div>
  );
}
