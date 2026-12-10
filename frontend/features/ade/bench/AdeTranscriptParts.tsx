'use client';

import React, { useEffect, useState } from 'react';
import {
  Check,
  ChevronRight,
  Compass,
  Copy,
  FilePlus2,
  FileText,
  Folder,
  Globe2,
  ListTodo,
  Pencil,
  Search,
  Terminal,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import type { AgentTool } from '@/features/agent/runtime/types';
import { AdeLoadingMark, AdeSpinner } from '../loading/AdeLoadingMark';
import { DisclosureReveal } from '../motion/motionPrimitives';
import { AdeArtifactCard } from './AdeArtifactCard';
import { AdeMermaidCard } from './AdeMermaidCard';
import {
  AdeSyntaxCode,
  PlanChecklistView,
  ToolDiffBlock,
  ViewedImagesStrip,
  extractPlanItems,
} from './AdeTranscriptExtras';
import { useAdeI18n } from '../i18n';

const PLAIN_LANGS = new Set(['text', 'plaintext', 'txt', 'plain']);

export function formatMessageTimestamp(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const date = new Date(ts);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  const dayStr = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const timeStr = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `${dayStr}, ${timeStr}`;
}

const KNOWN_FILE_EXTS = new Set([
  'md', 'mdx', 'markdown', 'txt', 'log', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'toml',
  'xml', 'html', 'htm', 'css', 'scss', 'less', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts',
  'py', 'rs', 'go', 'java', 'kt', 'swift', 'rb', 'php', 'c', 'cc', 'cpp', 'h', 'hpp', 'cs',
  'sh', 'bash', 'zsh', 'sql', 'graphql', 'gql', 'env', 'ini', 'cfg', 'conf', 'lock',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'rtf', 'png', 'jpg', 'jpeg', 'gif',
  'webp', 'svg', 'avif', 'mp3', 'wav', 'mp4', 'mov', 'webm', 'zip', 'tar', 'gz', 'sqlite',
  'sqlite3', 'db', 'duckdb', 'excalidraw', 'contextmap', 'puppyflow', 'puppyoneapp',
]);

const EXTENSIONLESS_FILENAMES = new Set([
  'Dockerfile', 'Makefile', 'Procfile', 'README', 'LICENSE', 'CHANGELOG', 'Cargo.lock',
  '.gitignore', '.env', '.env.local', '.env.example', '.dockerignore',
]);

export function stripLineAnchor(rawPath: string): string {
  return rawPath.trim().replace(/^file:\/\//i, '').replace(/^\/workspace\/repo\/?/, '').replace(/^\.\//, '').replace(/^\/+/, '').replace(/:\d+(?::\d+)?$/, '');
}

/** Semantic workspace file-path classifier matching Rust `markdown/reference.rs` (no JS/version false positives). */
export function looksLikeWorkspaceFilePath(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 140 || /\s/.test(trimmed)) return false;
  if (/^(https?:|mailto:|data:)/i.test(trimmed)) return false;
  if (/[()[\]{};=<>]/.test(trimmed)) return false;
  const cleaned = trimmed.replace(/:\d+(?::\d+)?$/, '');
  const base = cleaned.split('/').pop() ?? cleaned;
  if (EXTENSIONLESS_FILENAMES.has(base)) return true;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return false;
  const ext = base.slice(dot + 1).toLowerCase();
  if (!KNOWN_FILE_EXTS.has(ext)) return false;
  // Reject bare JS identifier property access like `console.log` (single dot, no slash, ambiguous ext `.log` or `.sh`? `console.log` has ext `log`!).
  if (!cleaned.includes('/') && /^(console|window|document|process|Math|Object|Array|JSON|Number|String|Date|Error|Promise)\./.test(cleaned)) {
    return false;
  }
  return true;
}

type SemanticToolCategory = 'explore' | 'command' | 'edit' | 'other';

function classifyTool(tool: AgentTool): SemanticToolCategory {
  const n = tool.name.toLowerCase();
  if (n.includes('bash') || n.includes('shell') || n.includes('exec') || n.includes('run')) {
    return 'command';
  }
  if (
    n.includes('read') ||
    n.includes('list') ||
    n.includes('ls') ||
    n.includes('search') ||
    n.includes('grep') ||
    n.includes('find') ||
    n.includes('glob') ||
    n.includes('stat')
  ) {
    return 'explore';
  }
  if (
    n.includes('write') ||
    n.includes('edit') ||
    n.includes('patch') ||
    n.includes('create') ||
    n.includes('delete') ||
    n.includes('move')
  ) {
    return 'edit';
  }
  return 'other';
}

function summarizeToolSubject(tool: AgentTool): string {
  const input = tool.input ?? {};
  if (typeof input.command === 'string') return input.command.slice(0, 80);
  if (typeof input.path === 'string') return input.path;
  if (typeof input.file_path === 'string') return input.file_path;
  if (typeof input.pattern === 'string') return input.pattern;
  if (typeof input.url === 'string') return input.url;
  const serialized = JSON.stringify(input);
  return serialized === '{}' ? '' : serialized.slice(0, 64);
}

const TOOL_GLYPH_RULES: ReadonlyArray<{
  keywords: readonly string[];
  Icon: LucideIcon;
}> = [
  { keywords: ['bash', 'shell', 'exec'], Icon: Terminal },
  { keywords: ['list', 'dir', 'ls'], Icon: Folder },
  { keywords: ['search', 'grep', 'find', 'glob'], Icon: Search },
  { keywords: ['read', 'cat', 'view'], Icon: FileText },
  { keywords: ['create', 'write'], Icon: FilePlus2 },
  { keywords: ['edit', 'patch'], Icon: Pencil },
  { keywords: ['web', 'http', 'fetch', 'browser'], Icon: Globe2 },
  { keywords: ['plan', 'todo'], Icon: ListTodo },
];

function SemanticToolGlyph({ toolName, isRunning }: { toolName: string; isRunning: boolean }) {
  const { t } = useAdeI18n();
  if (isRunning) return <AdeSpinner size={13} ariaLabel={t('tr.runningTool', { tool: toolName })} />;
  const lower = toolName.toLowerCase();
  const matched = TOOL_GLYPH_RULES.find(rule => rule.keywords.some(k => lower.includes(k)));
  const Icon = matched?.Icon ?? Wrench;
  return <Icon size={14} strokeWidth={1.65} />;
}

function extractToolDetailMeta(tool: AgentTool, output: string) {
  const commandStr = typeof tool.input?.command === 'string' ? tool.input.command : null;
  const planItems = extractPlanItems(tool);
  let filePath: string | null = null;
  if (typeof tool.input?.path === 'string') filePath = tool.input.path;
  else if (typeof tool.input?.file_path === 'string') filePath = tool.input.file_path;

  let diffStr: string | null = null;
  if (typeof tool.input?.diff === 'string') diffStr = tool.input.diff;
  else if (typeof tool.input?.patch === 'string') diffStr = tool.input.patch;
  else if (output.includes('@@') && (output.includes('\n+') || output.includes('\n-'))) diffStr = output;

  return { commandStr, planItems, filePath, diffStr };
}

function ToolCommandHeader({ commandStr }: { commandStr: string }) {
  const { t } = useAdeI18n();
  const [copiedCmd, setCopiedCmd] = useState(false);
  return (
    <div className="ade-tool-cmd-head">
      <span className="ade-tool-cmd-prompt">$ {commandStr}</span>
      <button
        type="button"
        className="ade-artifact-copy-btn"
        aria-label={t('tr.copyCommand')}
        onClick={() => {
          void navigator.clipboard?.writeText(commandStr);
          setCopiedCmd(true);
          window.setTimeout(() => setCopiedCmd(false), 1400);
        }}
      >
        {copiedCmd ? <Check size={11} strokeWidth={2} /> : <Copy size={11} strokeWidth={1.8} />}
      </button>
    </div>
  );
}

function ToolPrimaryBody({
  tool,
  meta,
  onOpenFile,
}: {
  tool: AgentTool;
  meta: ReturnType<typeof extractToolDetailMeta>;
  onOpenFile?: (path: string) => void;
}) {
  if (meta.planItems) return <PlanChecklistView items={meta.planItems} />;
  if (meta.diffStr && meta.filePath) {
    return (
      <ToolDiffBlock
        filePath={stripLineAnchor(meta.filePath)}
        diffText={meta.diffStr}
        onOpenFile={onOpenFile}
      />
    );
  }
  if (meta.commandStr) return <ToolCommandHeader commandStr={meta.commandStr} />;
  return (
    <>
      {meta.filePath && onOpenFile && (
        <button
          type="button"
          className="ade-tool-diff-file"
          onClick={() => onOpenFile(stripLineAnchor(meta.filePath!))}
        >
          <FileText size={12} strokeWidth={1.7} />
          <span>{stripLineAnchor(meta.filePath)}</span>
        </button>
      )}
      <pre className="ade-tool-pre">{JSON.stringify(tool.input, null, 2)}</pre>
    </>
  );
}

function ToolExpandedDetail({
  tool,
  output,
  onOpenFile,
}: {
  tool: AgentTool;
  output: string;
  onOpenFile?: (path: string) => void;
}) {
  const { t } = useAdeI18n();
  const [showAllLines, setShowAllLines] = useState(false);
  const meta = extractToolDetailMeta(tool, output);
  const outputLines = output ? output.split('\n') : [];
  const isClipped = !showAllLines && outputLines.length > 8;
  const displayOutput = isClipped ? outputLines.slice(0, 8).join('\n') : output;

  return (
    <div className="ade-tool-detail">
      <ToolPrimaryBody tool={tool} meta={meta} onOpenFile={onOpenFile} />
      {!meta.diffStr && displayOutput && (
        <div className="ade-tool-output-wrap" data-clipped={isClipped ? 'true' : 'false'}>
          <pre className="ade-tool-pre ade-tool-output">{displayOutput}</pre>
        </div>
      )}
      {!meta.diffStr && outputLines.length > 8 && (
        <button
          type="button"
          className="ade-tool-show-all"
          onClick={() => setShowAllLines(prev => !prev)}
        >
          {showAllLines ? t('tr.showLess') : t('tr.showAllLines', { n: outputLines.length })}
        </button>
      )}
    </div>
  );
}

/**
 * Exact port of Rust `elements/tool.rs` & `elements/command_card.rs`:
 * - ZERO pass/fail checkmarks or alert badges on step rows
 * - Hover-only smooth-rotating chevron (0 -> 90deg)
 * - 8-line clipped output with fade + "Show all N lines" toggle
 */
export function ToolStepRow({
  tool,
  nested = false,
  onOpenFile,
}: {
  tool: AgentTool;
  nested?: boolean;
  onOpenFile?: (path: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const output = (tool.result?.content ?? [])
    .filter(p => p.type === 'text')
    .map(p => p.text ?? '')
    .join('\n');
  const isRunning = tool.state === 'executing' || tool.state === 'approved';
  const subject = summarizeToolSubject(tool);

  return (
    <div className="ade-tool-step" data-nested={nested ? 'true' : 'false'}>
      <button
        type="button"
        className="ade-tool-step-row"
        data-expanded={expanded ? 'true' : 'false'}
        onClick={() => setExpanded(e => !e)}
      >
        <span className="ade-tool-glyph">
          <SemanticToolGlyph toolName={tool.name} isRunning={isRunning} />
        </span>
        <span className="ade-tool-action">{tool.name}</span>
        {subject && <span className="ade-tool-subject">{subject}</span>}
        <span className="ade-tool-chevron" data-expanded={expanded ? 'true' : 'false'}>
          <ChevronRight size={13} strokeWidth={1.8} />
        </span>
      </button>

      <DisclosureReveal open={expanded}>
        <ToolExpandedDetail tool={tool} output={output} onOpenFile={onOpenFile} />
      </DisclosureReveal>
      <ViewedImagesStrip tools={[tool]} />
    </div>
  );
}

type ToolRenderChunk =
  | { kind: 'single'; tool: AgentTool }
  | { kind: 'group'; id: string; category: 'explore' | 'command'; tools: AgentTool[] };

/** Exact port of Rust semantic folding: groups settled consecutive explore or command runs. */
function buildSemanticToolChunks(tools: readonly AgentTool[]): ToolRenderChunk[] {
  const chunks: ToolRenderChunk[] = [];
  for (const tool of tools) {
    const settled = tool.state !== 'executing' && tool.state !== 'approved' && tool.state !== 'waiting';
    const cat = classifyTool(tool);
    const groupable = settled && (cat === 'explore' || cat === 'command');
    const prev = chunks.at(-1);
    if (groupable && prev?.kind === 'group' && prev.category === cat) {
      prev.tools.push(tool);
    } else if (groupable) {
      chunks.push({ kind: 'group', id: tool.call_id, category: cat, tools: [tool] });
    } else {
      chunks.push({ kind: 'single', tool });
    }
  }
  return chunks.map(chunk =>
    chunk.kind === 'group' && chunk.tools.length === 1
      ? { kind: 'single', tool: chunk.tools[0]! }
      : chunk,
  );
}

function summarizeExploreGroup(tools: readonly AgentTool[]): string {
  let folders = 0;
  let files = 0;
  let searches = 0;
  for (const t of tools) {
    const n = t.name.toLowerCase();
    if (n.includes('list') || n.includes('ls') || n.includes('dir')) folders += 1;
    else if (n.includes('search') || n.includes('grep') || n.includes('find') || n.includes('glob')) searches += 1;
    else files += 1;
  }
  const parts: string[] = [];
  if (folders > 0) parts.push(`${folders} ${folders === 1 ? 'folder' : 'folders'}`);
  if (files > 0) parts.push(`${files} ${files === 1 ? 'file' : 'files'}`);
  if (searches > 0) parts.push(`${searches} ${searches === 1 ? 'search' : 'searches'}`);
  return parts.length > 0 ? parts.join(', ') : `${tools.length} steps`;
}

function SemanticToolGroupRow({
  category,
  tools,
  onOpenFile,
}: {
  category: 'explore' | 'command';
  tools: readonly AgentTool[];
  onOpenFile?: (path: string) => void;
}) {
  const { t } = useAdeI18n();
  const [expanded, setExpanded] = useState(false);
  const label = category === 'explore' ? t('tr.explored') : t('tr.ranCommands', { n: tools.length });
  const detail = category === 'explore' ? summarizeExploreGroup(tools) : '';

  return (
    <div className="ade-tool-step">
      <button
        type="button"
        className="ade-tool-step-row"
        data-expanded={expanded ? 'true' : 'false'}
        onClick={() => setExpanded(e => !e)}
      >
        <span className="ade-tool-glyph">
          {category === 'explore' ? (
            <Compass size={14} strokeWidth={1.65} />
          ) : (
            <Terminal size={14} strokeWidth={1.65} />
          )}
        </span>
        <span className="ade-tool-action">{label}</span>
        {detail && <span className="ade-tool-subject">{detail}</span>}
        <span className="ade-tool-chevron" data-expanded={expanded ? 'true' : 'false'}>
          <ChevronRight size={13} strokeWidth={1.8} />
        </span>
      </button>
      <DisclosureReveal open={expanded}>
        <div className="ade-tool-nested">
          {tools.map(tool => (
            <ToolStepRow key={tool.call_id} tool={tool} nested onOpenFile={onOpenFile} />
          ))}
        </div>
      </DisclosureReveal>
      {!expanded && <ViewedImagesStrip tools={tools} />}
    </div>
  );
}

export function SemanticToolList({
  tools,
  onOpenFile,
}: {
  tools: readonly AgentTool[];
  onOpenFile?: (path: string) => void;
}) {
  const chunks = buildSemanticToolChunks(tools);
  return (
    <div className="ade-tool-group">
      {chunks.map(chunk =>
        chunk.kind === 'single' ? (
          <ToolStepRow key={chunk.tool.call_id} tool={chunk.tool} onOpenFile={onOpenFile} />
        ) : (
          <SemanticToolGroupRow
            key={chunk.id}
            category={chunk.category}
            tools={chunk.tools}
            onOpenFile={onOpenFile}
          />
        ),
      )}
    </div>
  );
}

export function AssistantCodeBlock({
  className,
  children,
  dark,
  streaming,
  onOpenHtmlArtifact,
}: {
  className?: string;
  children?: React.ReactNode;
  dark: boolean;
  streaming: boolean;
  onOpenHtmlArtifact: (html: string, title: string) => void;
}) {
  const { t } = useAdeI18n();
  const [copied, setCopied] = useState(false);
  const langMatch = /language-([\w-]+)/.exec(className || '');
  const lang = (langMatch?.[1] ?? '').toLowerCase();
  const code = String(children ?? '').replace(/\n$/, '');

  if (!streaming && (lang === 'html' || lang === 'htm' || lang === 'svg')) {
    return (
      <AdeArtifactCard
        language={lang}
        code={code}
        dark={dark}
        onOpenInteractive={onOpenHtmlArtifact}
      />
    );
  }
  if (!streaming && lang === 'mermaid') {
    return <AdeMermaidCard code={code} />;
  }

  const displayLang = lang && !PLAIN_LANGS.has(lang) ? lang : '';
  const isDiff = lang === 'diff' || lang === 'patch';

  return (
    <div className="ade-code-block">
      {displayLang && <span className="ade-code-lang">{displayLang}</span>}
      <button
        type="button"
        className="ade-code-copy"
        onClick={() => {
          void navigator.clipboard?.writeText(code);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1600);
        }}
      >
        {copied ? <Check size={11.5} strokeWidth={2} /> : <Copy size={11.5} strokeWidth={1.85} />}
        <span>{copied ? t('copied') : t('copy')}</span>
      </button>
      <pre className="ade-code-pre">
        {isDiff ? (
          <code>
            {code.split('\n').map((line, idx) => {
              let diffKind: 'add' | 'del' | 'meta' | undefined;
              if (line.startsWith('+') && !line.startsWith('+++')) diffKind = 'add';
              else if (line.startsWith('-') && !line.startsWith('---')) diffKind = 'del';
              else if (line.startsWith('@@')) diffKind = 'meta';
              return (
                <span key={idx} className="ade-diff-line" data-diff={diffKind}>
                  {line}
                  {'\n'}
                </span>
              );
            })}
          </code>
        ) : (
          <AdeSyntaxCode code={code} language={displayLang} />
        )}
      </pre>
    </div>
  );
}

/** Exact port of Rust `transcript/live_tail.rs` (pulsing dots + label + elapsed timer after 5s). */
export function LiveThinkingTail({
  startedAtIso,
  hasTools,
}: {
  startedAtIso: string;
  hasTools: boolean;
}) {
  const { t } = useAdeI18n();
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    const startMs = Date.parse(startedAtIso) || Date.now();
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [startedAtIso]);

  return (
    <div className="ade-assistant-thinking" role="status" aria-label={hasTools ? t('tr.working') : t('tr.thinking')}>
      <span>{hasTools ? t('tr.working') : t('tr.thinking')}</span>
      <AdeLoadingMark layout="inline" size="xs" ariaHidden />
      {elapsedSec >= 5 && <span className="ade-thinking-elapsed">{elapsedSec}s</span>}
    </div>
  );
}
