'use client';

import React, { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, ExternalLink, Globe, RotateCw } from 'lucide-react';
import { useAdeRuntime } from '../store/adeRuntime';
import { useAdeI18n } from '../i18n';

function normalizeBrowserUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Embedded ADE Browser surface (`Surface::Browser` in ContextDrawer). */
export function DrawerBrowserPane({ initialUrl }: { initialUrl: string | null }) {
  const { t } = useAdeI18n();
  const { library, home } = useAdeRuntime();
  const [history, setHistory] = useState<string[]>(() => (initialUrl ? [initialUrl] : []));
  const [historyIdx, setHistoryIdx] = useState<number>(() => (initialUrl ? 0 : -1));
  const [addressDraft, setAddressDraft] = useState<string>(initialUrl ?? '');
  const [reloadTick, setReloadTick] = useState(0);

  const activeUrl = history[historyIdx] ?? initialUrl ?? '';
  const safeUrl = useMemo(() => normalizeBrowserUrl(activeUrl), [activeUrl]);

  const navigateTo = (nextRaw: string) => {
    const normalized = normalizeBrowserUrl(nextRaw);
    if (!normalized) return;
    const nextHist = [...history.slice(0, historyIdx + 1), normalized].slice(-32);
    setHistory(nextHist);
    setHistoryIdx(nextHist.length - 1);
    setAddressDraft(normalized);
    if (home.getSnapshot().view === 'computer') library.openBrowserUrl(normalized);
  };

  return (
    <div className="ade-browser-pane">
      <div className="ade-drawer-subbar ade-browser-bar">
        <button
          type="button"
          className="ade-subbar-icon-btn"
          aria-label={t('dr.back')}
          disabled={historyIdx <= 0}
          onClick={() => {
            const next = Math.max(0, historyIdx - 1);
            setHistoryIdx(next);
            setAddressDraft(history[next] ?? '');
          }}
        >
          <ChevronLeft size={15} strokeWidth={1.6} />
        </button>
        <button
          type="button"
          className="ade-subbar-icon-btn"
          aria-label={t('dr.forward')}
          disabled={historyIdx < 0 || historyIdx >= history.length - 1}
          onClick={() => {
            const next = Math.min(history.length - 1, historyIdx + 1);
            setHistoryIdx(next);
            setAddressDraft(history[next] ?? '');
          }}
        >
          <ChevronRight size={15} strokeWidth={1.6} />
        </button>
        <button
          type="button"
          className="ade-subbar-icon-btn"
          aria-label={t('dr.reloadPage')}
          disabled={!safeUrl}
          onClick={() => setReloadTick(t => t + 1)}
        >
          <RotateCw size={13} strokeWidth={1.6} />
        </button>

        <form
          className="ade-browser-url-form"
          onSubmit={e => {
            e.preventDefault();
            navigateTo(addressDraft);
          }}
        >
          <Globe size={13} strokeWidth={1.6} style={{ color: 'var(--po-text-subtle)', flexShrink: 0 }} />
          <input
            type="text"
            className="ade-browser-url-input"
            value={addressDraft}
            placeholder="https://…"
            aria-label={t('dr.browserAddress')}
            onChange={e => setAddressDraft(e.target.value)}
          />
        </form>

        {safeUrl && (
          <a
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="ade-subbar-icon-btn"
            aria-label={t('dr.openNewTab')}
            title={t('dr.openNewTab')}
          >
            <ExternalLink size={14} strokeWidth={1.6} />
          </a>
        )}
      </div>

      {safeUrl ? (
        <div className="ade-browser-stage">
          <iframe
            key={`${safeUrl}:${reloadTick}`}
            src={safeUrl}
            title={safeUrl}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
            className="ade-browser-iframe"
          />
          <div className="ade-browser-footer-note">
            Some sites block embedding via X-Frame-Options.{' '}
            <a href={safeUrl} target="_blank" rel="noopener noreferrer" className="ade-inline-link">
              {t('dr.openExternally')}
            </a>
          </div>
        </div>
      ) : (
        <div className="ade-drawer-empty">
          <Globe size={20} strokeWidth={1.5} style={{ color: 'var(--po-text-subtle)' }} />
          <span>Enter a URL above or Alt+click a link in chat to browse here.</span>
        </div>
      )}
    </div>
  );
}
