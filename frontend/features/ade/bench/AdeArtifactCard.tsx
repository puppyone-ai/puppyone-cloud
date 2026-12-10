'use client';

import React, { useMemo, useState } from 'react';
import { ArrowUpRight, Check, Copy, Globe2, Image as ImageIcon } from 'lucide-react';
import { AdeFileTileIcon } from '../drawer/AdeFileTileIcon';
import { AdeSyntaxCode } from './AdeTranscriptExtras';
import { useAdeI18n, adeT, type AdeMessageKey } from '../i18n';

const ZERO_NETWORK_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;";
const STRICT_SVG_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:;";

function buildSandboxedSvgSrcDoc(svgCode: string, dark: boolean): string {
  const bg = dark ? '#161616' : '#fafafa';
  return `<!DOCTYPE html><html><head><meta charset="utf-8" /><meta http-equiv="Content-Security-Policy" content="${STRICT_SVG_CSP}" /><style>html,body{margin:0;padding:12px;display:flex;align-items:center;justify-content:center;min-height:100%;box-sizing:border-box;background:${bg};}svg{max-width:100%;max-height:320px;height:auto;}</style></head><body>${svgCode}</body></html>`;
}

function extractHtmlTitle(code: string): string | null {
  const match = /<title[^>]*>([^<]+)<\/title>/i.exec(code);
  const title = match?.[1]?.trim();
  return title && title.length > 0 ? title.slice(0, 80) : null;
}

function buildSandboxedSrcDoc(code: string, dark: boolean): string {
  const bg = dark ? '#161616' : '#fafafa';
  const fg = dark ? '#fafafa' : '#292723';
  return `<!DOCTYPE html><html><head><meta charset="utf-8" /><meta http-equiv="Content-Security-Policy" content="${ZERO_NETWORK_CSP}" /><style>html,body{margin:0;padding:0;font-family:system-ui,-apple-system,sans-serif;background:${bg};color:${fg};color-scheme:${dark ? 'dark' : 'light'};}</style></head><body>${code}</body></html>`;
}

const FILE_KIND_LABELS: Record<string, AdeMessageKey | 'Markdown'> = {
  html: 'card.html',
  htm: 'card.html',
  svg: 'card.svg',
  md: 'Markdown',
  mdx: 'Markdown',
  csv: 'card.table',
  tsv: 'card.table',
  xlsx: 'card.table',
  xls: 'card.table',
  pdf: 'card.pdf',
  json: 'card.data',
  yaml: 'card.data',
  yml: 'card.data',
  toml: 'card.data',
  png: 'card.image',
  jpg: 'card.image',
  jpeg: 'card.image',
  gif: 'card.image',
  webp: 'card.image',
};

function describeFileKind(name: string): string {
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  const kind = FILE_KIND_LABELS[ext];
  if (kind) return kind === 'Markdown' ? kind : adeT(kind);
  return ext ? ext.toUpperCase() : adeT('card.file');
}

export interface AdeArtifactCardProps {
  language: 'html' | 'htm' | 'svg';
  code: string;
  title?: string;
  dark?: boolean;
  onOpenInteractive?: (html: string, title: string) => void;
}

/** Exact port of Rust `agent_markdown/artifact_card.rs`: single View source toggle, accent Preview open, 22×22 Copy. */
export function AdeArtifactCard({
  language,
  code,
  title,
  dark = false,
  onOpenInteractive,
}: AdeArtifactCardProps) {
  const { t } = useAdeI18n();
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);

  const isSvg = language === 'svg';
  const extractedTitle = useMemo(() => (isSvg ? null : extractHtmlTitle(code)), [code, isSvg]);
  const label = title || extractedTitle || (isSvg ? 'SVG Preview' : 'HTML Preview');
  const srcDoc = useMemo(
    () => (isSvg ? buildSandboxedSvgSrcDoc(code, dark) : buildSandboxedSrcDoc(code, dark)),
    [code, dark, isSvg],
  );

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  let stageContent: React.ReactNode;
  if (showSource) {
    stageContent = (
      <pre className="ade-artifact-source">
        <AdeSyntaxCode code={code} language={isSvg ? 'xml' : 'html'} />
      </pre>
    );
  } else if (isSvg) {
    stageContent = (
      <div className="ade-artifact-preview-wrap ade-artifact-svg-wrap">
        <iframe
          title={label}
          sandbox=""
          srcDoc={srcDoc}
          className="ade-artifact-iframe ade-artifact-svg-iframe"
        />
      </div>
    );
  } else {
    stageContent = (
      <div className="ade-artifact-preview-wrap">
        <iframe
          title={label}
          sandbox="allow-scripts"
          srcDoc={srcDoc}
          className="ade-artifact-iframe"
        />
      </div>
    );
  }

  return (
    <div className="ade-artifact-card">
      <div className="ade-artifact-header">
        <div className="ade-artifact-title-group">
          <span className="ade-artifact-kind-icon">
            {isSvg ? <ImageIcon size={13} strokeWidth={1.8} /> : <Globe2 size={13} strokeWidth={1.8} />}
          </span>
          <span className="ade-artifact-title">{label}</span>
          <span className="ade-artifact-badge">{isSvg ? 'SVG' : 'HTML'}</span>
        </div>
        <div className="ade-artifact-actions">
          <button
            type="button"
            className="ade-artifact-btn"
            onClick={() => setShowSource(prev => !prev)}
          >
            <span>{showSource ? t('card.preview') : t('card.viewSource')}</span>
          </button>
          {onOpenInteractive && (
            <button
              type="button"
              className="ade-artifact-btn ade-artifact-btn-accent"
              aria-label={t('card.openPreview')}
              onClick={() => onOpenInteractive(srcDoc, label)}
            >
              <span>Preview</span>
              <ArrowUpRight size={12} strokeWidth={1.9} />
            </button>
          )}
          <button
            type="button"
            className="ade-artifact-copy-btn"
            aria-label={copied ? t('copied') : t('card.copySource')}
            title={copied ? t('copied') : t('copy')}
            onClick={handleCopy}
          >
            {copied ? <Check size={12} strokeWidth={2} /> : <Copy size={12} strokeWidth={1.8} />}
          </button>
        </div>
      </div>

      {stageContent}
    </div>
  );
}

/** Exact port of Rust `agent_markdown/chips/cards.rs` Claude-style single-layer File Artifact Card. */
export function AdeFileChipCard({
  path,
  dark = false,
  onOpen,
}: {
  path: string;
  dark?: boolean;
  onOpen: (path: string) => void;
}) {
  const name = path.split('/').pop() || path;
  const kindLabel = describeFileKind(name);
  return (
    <button type="button" className="ade-file-artifact-card" onClick={() => onOpen(path)}>
      <span className="ade-file-artifact-icon">
        <AdeFileTileIcon name={name} type="file" dark={dark} size={20} />
      </span>
      <span className="ade-file-artifact-meta">
        <span className="ade-file-artifact-title">{name}</span>
        <span className="ade-file-artifact-sub">
          {kindLabel} · {path}
        </span>
      </span>
    </button>
  );
}
