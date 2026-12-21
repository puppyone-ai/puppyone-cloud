'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { Brain, Check, ChevronRight, Circle, Clock, ExternalLink, FileCode2, FileText } from 'lucide-react';
import { useWorkspaceFiles } from '@/lib/hooks/useWorkspaceFiles';
import type { AgentRun, AgentTool } from '@/features/agent/runtime/types';
import { DisclosureReveal } from '../motion/motionPrimitives';
import { useAdeI18n } from '../i18n';

const SYNTAX_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default',
  'delete', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn', 'for', 'from',
  'function', 'if', 'impl', 'import', 'in', 'interface', 'let', 'match', 'mut', 'new', 'null',
  'pub', 'return', 'self', 'static', 'struct', 'super', 'switch', 'this', 'throw', 'trait',
  'true', 'try', 'type', 'typeof', 'undefined', 'use', 'var', 'void', 'where', 'while', 'yield',
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'TABLE', 'JOIN', 'ORDER',
]);

type TokenKind = 'plain' | 'comment' | 'string' | 'number' | 'keyword';

function scanQuotedSpan(line: string, start: number): number {
  const quote = line[start];
  let j = start + 1;
  while (j < line.length && line[j] !== quote) {
    j += line[j] === '\\' ? 2 : 1;
  }
  return Math.min(line.length, j + 1);
}

function scanNextToken(line: string, i: number): { kind: TokenKind; next: number } {
  const ch = line[i]!;
  if ((ch === '/' && line[i + 1] === '/') || (ch === '#' && (i === 0 || line[i - 1] === ' '))) {
    return { kind: 'comment', next: line.length };
  }
  if (ch === '"' || ch === "'" || ch === '`') {
    return { kind: 'string', next: scanQuotedSpan(line, i) };
  }
  if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]!))) {
    let j = i + 1;
    while (j < line.length && /[0-9._xXa-fA-F]/.test(line[j]!)) j += 1;
    return { kind: 'number', next: j };
  }
  if (/[A-Za-z_$]/.test(ch)) {
    let j = i + 1;
    while (j < line.length && /[A-Za-z0-9_$]/.test(line[j]!)) j += 1;
    return { kind: SYNTAX_KEYWORDS.has(line.slice(i, j)) ? 'keyword' : 'plain', next: j };
  }
  let j = i + 1;
  while (j < line.length && !/['"`0-9A-Za-z_$/#]/.test(line[j]!)) j += 1;
  return { kind: 'plain', next: j };
}

function tokenizeCodeLine(line: string): Array<{ kind: TokenKind; text: string }> {
  const tokens: Array<{ kind: TokenKind; text: string }> = [];
  let i = 0;
  while (i < line.length) {
    const { kind, next } = scanNextToken(line, i);
    tokens.push({ kind, text: line.slice(i, next) });
    i = next;
  }
  return tokens;
}

/** Lightweight zero-dependency syntax highlighter matching Rust `--po-md-syntax-*` roles. */
export function AdeSyntaxCode({ code, language }: { code: string; language?: string }) {
  const lines = useMemo(() => code.split('\n'), [code]);
  const highlight = Boolean(language && language !== 'text' && language !== 'plaintext');

  // Very large pastes should not mount tens of thousands of spans on each delta.
  if (!highlight || code.length > 32_768) {
    return <code>{code}</code>;
  }

  return (
    <code>
      {lines.map((line, lineIdx) => (
        <React.Fragment key={lineIdx}>
          {tokenizeCodeLine(line).map((tok, tokIdx) =>
            tok.kind === 'plain' ? (
              <React.Fragment key={tokIdx}>{tok.text}</React.Fragment>
            ) : (
              <span key={tokIdx} className={`ade-syn-${tok.kind}`}>
                {tok.text}
              </span>
            ),
          )}
          {lineIdx < lines.length - 1 ? '\n' : ''}
        </React.Fragment>
      ))}
    </code>
  );
}

/** Resolves relative workspace images (`![alt](assets/chart.png)`) via authenticated file API. */
export function WorkspaceMarkdownImage({
  projectId,
  src,
  alt,
  onOpenFile,
}: {
  projectId: string;
  src?: string;
  alt?: string;
  onOpenFile: (path: string) => void;
}) {
  const { t } = useAdeI18n();
  const { files } = useWorkspaceFiles();
  const [image, setImage] = useState<{ key: string; url: string | null } | null>(null);

  const rawSrc = (src ?? '').trim();
  const isExternal = /^(https?:|data:|blob:)/i.test(rawSrc);
  const cleanWorkspacePath = decodePath(rawSrc.replace(/^file:\/\//i, '').replace(/^\.\//, '').replace(/^\/+/, ''));
  const key = JSON.stringify([projectId, cleanWorkspacePath]);
  const blobUrl = image?.key === key ? image.url : undefined;

  useEffect(() => {
    if (!rawSrc || isExternal || !cleanWorkspacePath) return;
    const ctrl = new AbortController();
    let createdUrl: string | null = null;
    setImage(null);
    void files
      .fetchRawBlob(projectId, cleanWorkspacePath, { signal: ctrl.signal })
      .then(blob => {
        if (ctrl.signal.aborted) return;
        createdUrl = URL.createObjectURL(blob);
        setImage({ key, url: createdUrl });
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setImage({ key, url: null });
      });
    return () => {
      ctrl.abort();
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [cleanWorkspacePath, files, isExternal, projectId, rawSrc, key]);

  if (!rawSrc) return null;
  if (isExternal) {
    return (
      <img src={rawSrc} alt={alt ?? ''} className="ade-md-image" loading="lazy" />
    );
  }
  if (blobUrl === null) {
    return (
      <button
        type="button"
        className="ade-inline-file-chip"
        onClick={() => onOpenFile(cleanWorkspacePath)}
      >
        <FileText size={11.5} strokeWidth={1.75} />
        <span>{alt || cleanWorkspacePath}</span>
      </button>
    );
  }
  if (!blobUrl) {
    return <span className="ade-md-image-placeholder">{alt || cleanWorkspacePath}</span>;
  }
  return (
    <button
      type="button"
      className="ade-md-image-btn"
      title={t('tr.open', { path: cleanWorkspacePath })}
      onClick={() => onOpenFile(cleanWorkspacePath)}
    >
      <img src={blobUrl} alt={alt ?? cleanWorkspacePath} className="ade-md-image"
        onError={() => setImage({ key, url: null })} />
    </button>
  );
}

function decodePath(path: string) {
  try { return decodeURIComponent(path); } catch { return path; }
}

/** Routes markdown links: workspace paths open in Preview Drawer; external links open safely in new tab. */
export function WorkspaceMarkdownLink({
  href,
  children,
  onOpenFile,
  onOpenUrl,
}: {
  href?: string;
  children?: React.ReactNode;
  onOpenFile: (path: string) => void;
  onOpenUrl?: (url: string) => void;
}) {
  const raw = (href ?? '').trim();
  if (!raw) return <span>{children}</span>;
  if (raw.startsWith('#')) {
    return <a href={raw} className="ade-md-link">{children}</a>;
  }
  if (/^https?:\/\//i.test(raw)) {
    return (
      <a
        href={raw}
        target="_blank"
        rel="noopener noreferrer"
        className="ade-md-link ade-md-link-ext"
        onClick={e => {
          if (onOpenUrl && e.altKey) {
            e.preventDefault();
            onOpenUrl(raw);
          }
        }}
      >
        <span>{children}</span>
        <ExternalLink size={10.5} strokeWidth={1.8} className="ade-md-link-ext-icon" />
      </a>
    );
  }
  if (/^mailto:/i.test(raw)) {
    return <a href={raw} className="ade-md-link">{children}</a>;
  }
  const cleanPath = raw
    .replace(/^file:\/\//i, '')
    .replace(/^\/workspace\/repo\/?/, '')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/#.*$/, '')
    .replace(/:\d+(?::\d+)?$/, '');

  return (
    <button
      type="button"
      className="ade-inline-file-chip ade-md-file-link"
      onClick={() => onOpenFile(decodePath(cleanPath))}
    >
      <FileText size={11.5} strokeWidth={1.75} />
      <span>{children}</span>
    </button>
  );
}

export function extractReasoningFromRun(run: AgentRun): { reasoning: string | null; cleanText: string } {
  const rawText = run.snapshot.text ?? '';
  const explicit = (run.snapshot.reasoning ?? run.snapshot.thinking ?? '').trim();
  const thinkMatch = /^<think>([\s\S]*?)<\/think>\s*/i.exec(rawText);
  if (thinkMatch) {
    const inside = thinkMatch[1]?.trim() ?? '';
    return {
      reasoning: explicit || inside || null,
      cleanText: rawText.slice(thinkMatch[0].length),
    };
  }
  return { reasoning: explicit || null, cleanText: rawText };
}

/** Exact port of Rust `agent_activity_views/reasoning.rs`: collapsible "Thought for X s" block. */
export function ThinkingBlock({
  reasoning,
  durationSec,
}: {
  reasoning: string;
  durationSec: number;
}) {
  const { t } = useAdeI18n();
  const [expanded, setExpanded] = useState(false);
  const label = durationSec >= 2 ? t('tr.thoughtFor', { n: durationSec }) : t('tr.thoughtBriefly');

  return (
    <div className="ade-thinking-block">
      <button
        type="button"
        className="ade-tool-step-row"
        data-expanded={expanded ? 'true' : 'false'}
        onClick={() => setExpanded(prev => !prev)}
      >
        <span className="ade-tool-glyph">
          <Brain size={13.5} strokeWidth={1.65} />
        </span>
        <span className="ade-tool-action">{label}</span>
        <span className="ade-tool-chevron" data-expanded={expanded ? 'true' : 'false'}>
          <ChevronRight size={13} strokeWidth={1.8} />
        </span>
      </button>
      <DisclosureReveal open={expanded}>
        <div className="ade-thinking-prose">{reasoning}</div>
      </DisclosureReveal>
    </div>
  );
}

/** Renders inline base64 screenshots/plots returned by tool results (even when step is folded). */
export function ViewedImagesStrip({
  tools,
}: {
  tools: readonly AgentTool[];
}) {
  const images = useMemo(() => {
    const out: Array<{ key: string; src: string; name: string }> = [];
    for (const tool of tools) {
      const parts = tool.result?.content ?? [];
      parts.forEach((part, idx) => {
        if (part.type === 'image' && part.data) {
          const mime = part.mimeType || part.mime_type || 'image/png';
          out.push({
            key: `${tool.call_id}-${idx}`,
            src: `data:${mime};base64,${part.data}`,
            name: tool.name,
          });
        }
      });
    }
    return out;
  }, [tools]);

  if (images.length === 0) return null;
  return (
    <div className="ade-viewed-images">
      {images.map(img => (
        <a
          key={img.key}
          href={img.src}
          target="_blank"
          rel="noopener noreferrer"
          className="ade-viewed-image-card"
          title={img.name}
        >
          <img src={img.src} alt={img.name} className="ade-viewed-image-thumb" />
        </a>
      ))}
    </div>
  );
}

interface PlanStepItem {
  label: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export function extractPlanItems(tool: AgentTool): PlanStepItem[] | null {
  const lower = tool.name.toLowerCase();
  if (!lower.includes('plan') && !lower.includes('todo')) return null;
  const rawList = tool.input?.todos ?? tool.input?.items ?? tool.input?.steps;
  if (!Array.isArray(rawList) || rawList.length === 0) return null;
  return rawList
    .map(item => {
      if (typeof item === 'string') return { label: item, status: 'pending' as const };
      if (!item || typeof item !== 'object') return null;
      const obj = item as Record<string, unknown>;
      const label = String(obj.content ?? obj.title ?? obj.text ?? obj.step ?? '').trim();
      if (!label) return null;
      const rawStatus = String(obj.status ?? '').toLowerCase();
      let status: PlanStepItem['status'] = 'pending';
      if (rawStatus === 'completed' || rawStatus === 'done') status = 'completed';
      else if (rawStatus === 'in_progress' || rawStatus === 'inprogress' || rawStatus === 'running') {
        status = 'in_progress';
      }
      return { label, status };
    })
    .filter((v): v is PlanStepItem => v !== null);
}

export function PlanChecklistView({ items }: { items: readonly PlanStepItem[] }) {
  return (
    <ul className="ade-plan-list">
      {items.map((item, idx) => (
        <li key={idx} className="ade-plan-item" data-status={item.status}>
          <span className="ade-plan-icon">
            {item.status === 'completed' ? (
              <Check size={11.5} strokeWidth={2.2} />
            ) : (
              <Circle size={10} strokeWidth={2} />
            )}
          </span>
          <span>{item.label}</span>
        </li>
      ))}
    </ul>
  );
}

export function ToolDiffBlock({
  filePath,
  diffText,
  onOpenFile,
}: {
  filePath: string;
  diffText: string;
  onOpenFile?: (path: string) => void;
}) {
  const lines = diffText.split('\n');
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) removed += 1;
  }

  return (
    <div className="ade-tool-diff">
      <div className="ade-tool-diff-head">
        <button
          type="button"
          className="ade-tool-diff-file"
          onClick={() => onOpenFile?.(filePath)}
        >
          <FileCode2 size={12} strokeWidth={1.7} />
          <span>{filePath}</span>
        </button>
        <span className="ade-tool-diff-stats">
          {added > 0 && <span className="ade-diff-stat-add">+{added}</span>}
          {removed > 0 && <span className="ade-diff-stat-del">−{removed}</span>}
        </span>
      </div>
      <pre className="ade-tool-pre ade-tool-diff-body">
        <code>
          {lines.slice(0, 40).map((line, idx) => {
            let kind: 'add' | 'del' | 'meta' | undefined;
            if (line.startsWith('+') && !line.startsWith('+++')) kind = 'add';
            else if (line.startsWith('-') && !line.startsWith('---')) kind = 'del';
            else if (line.startsWith('@@')) kind = 'meta';
            return (
              <span key={idx} className="ade-diff-line" data-diff={kind}>
                {line}
                {'\n'}
              </span>
            );
          })}
        </code>
      </pre>
    </div>
  );
}

function tallyTimelineLanes(tools: readonly AgentTool[]) {
  let explore = 0;
  let cmd = 0;
  let edit = 0;
  let wait = 0;
  for (const t of tools) {
    const n = t.name.toLowerCase();
    if (t.state === 'waiting') wait += 1;
    else if (n.includes('bash') || n.includes('shell') || n.includes('exec')) cmd += 1;
    else if (n.includes('write') || n.includes('edit') || n.includes('patch') || n.includes('create')) edit += 1;
    else explore += 1;
  }
  return { explore, cmd, edit, wait, total: Math.max(1, explore + cmd + edit + wait + 1) };
}

/** Exact port of Rust `transcript/turn_header.rs`: "Worked for X s" + 6-lane color ribbon. */
export function TurnTimelineRibbon({
  run,
  active,
}: {
  run: AgentRun;
  active: boolean;
}) {
  const { t } = useAdeI18n();
  const [expanded, setExpanded] = useState(false);
  const tools = run.tools ?? [];
  const startMs = Date.parse(run.created_at) || 0;
  const endMs = active ? Date.now() : Date.parse(run.updated_at) || startMs;
  const durationSec = Math.max(0, Math.round((endMs - startMs) / 1000));

  if (tools.length === 0 && durationSec < 2) return null;

  const lanes = tallyTimelineLanes(tools);
  const breakdownItems = [
    lanes.explore > 0 ? t('tr.laneExplore', { n: lanes.explore }) : null,
    lanes.cmd > 0 ? t('tr.laneCommands', { n: lanes.cmd }) : null,
    lanes.edit > 0 ? t('tr.laneEdits', { n: lanes.edit }) : null,
    lanes.wait > 0 ? t('tr.laneWaiting', { n: lanes.wait }) : null,
    t('tr.laneTotal', { n: durationSec }),
  ].filter((item): item is string => item !== null);

  return (
    <div className="ade-turn-timeline">
      <button
        type="button"
        className="ade-turn-timeline-trigger"
        onClick={() => setExpanded(prev => !prev)}
      >
        <Clock size={11.5} strokeWidth={1.7} />
        <span>{active ? t('tr.workingFor', { n: durationSec }) : t('tr.workedFor', { n: durationSec })}</span>
        <span className="ade-turn-ribbon" aria-hidden="true">
          {lanes.explore > 0 && <span className="ade-ribbon-seg" data-lane="explore" style={{ flex: lanes.explore }} />}
          {lanes.cmd > 0 && <span className="ade-ribbon-seg" data-lane="run" style={{ flex: lanes.cmd }} />}
          {lanes.edit > 0 && <span className="ade-ribbon-seg" data-lane="edit" style={{ flex: lanes.edit }} />}
          {lanes.wait > 0 && <span className="ade-ribbon-seg" data-lane="waiting" style={{ flex: lanes.wait }} />}
          <span className="ade-ribbon-seg" data-lane="output" style={{ flex: Math.max(1, Math.round(lanes.total * 0.25)) }} />
        </span>
      </button>
      <DisclosureReveal open={expanded}>
        <div className="ade-turn-timeline-breakdown">
          {breakdownItems.map(item => (
            <span key={item}>{item}</span>
          ))}
        </div>
      </DisclosureReveal>
    </div>
  );
}

export function extractTouchedFiles(tools: readonly AgentTool[] | undefined): string[] {
  if (!tools?.length) return [];
  const paths = new Set<string>();
  for (const tool of tools) {
    const raw =
      (typeof tool.input?.path === 'string' && tool.input.path) ||
      (typeof tool.input?.file_path === 'string' && tool.input.file_path) ||
      (typeof tool.input?.target === 'string' && tool.input.target) ||
      null;
    if (raw && !raw.startsWith('.git/')) {
      paths.add(raw.replace(/^\/workspace\/repo\/?/, '').replace(/^\/+/, ''));
    }
  }
  return [...paths];
}
