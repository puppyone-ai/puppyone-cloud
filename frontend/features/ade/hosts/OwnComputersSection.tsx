'use client';

/**
 * "Your computers" at the bottom of the ADE sidebar: each PuppyOne desktop
 * install of this person, online or when last seen, and the folders it
 * shares. Working in them happens in the desktop app, so a computer opens
 * there (`<scheme>://open`, the desktop's return link).
 */
import React, { useState } from 'react';
import { ChevronRight, ExternalLink, Folder, Laptop, Monitor } from 'lucide-react';
import { desktopSchemeForHost } from '@/features/chat-apps/desktop-link';
import { useAdeI18n, type ResolvedAdeLanguage } from '../i18n';
import type { OwnComputer } from './hostsApi';
import { useOwnComputers } from './useOwnComputers';
import './ownComputers.css';

const UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
];

export function lastSeenText(iso: string | null, lang: ResolvedAdeLanguage, now = Date.now()): string | null {
  const at = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(at)) return null;
  const seconds = Math.round((at - now) / 1000);
  const format = new Intl.RelativeTimeFormat(lang === 'zh' ? 'zh-CN' : 'en', { numeric: 'auto' });
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit);
  }
  return format.format(0, 'minute');
}

export function desktopOpenUrl(hostname: string): string {
  return `${desktopSchemeForHost(hostname)}://open`;
}

function ComputerStatus({ computer }: { computer: OwnComputer }) {
  const { t, lang } = useAdeI18n();
  if (computer.online) return <span className="ade-own-status">{t('hosts.online')}</span>;
  const seen = lastSeenText(computer.lastSeenAt, lang);
  return <span className="ade-own-status">{seen ? t('hosts.lastSeen', { time: seen }) : t('hosts.offline')}</span>;
}

function ComputerFolders({ computer }: { computer: OwnComputer }) {
  const { t } = useAdeI18n();
  const href = typeof window === 'undefined' ? '#' : desktopOpenUrl(window.location.hostname);
  return (
    <div className="ade-own-folders">
      {computer.folders.length === 0 && <p className="ade-own-hint">{t('hosts.noFolders')}</p>}
      {computer.folders.map(folder => (
        <div key={folder.id} className="ade-own-folder">
          <Folder size={13} strokeWidth={1.7} />
          <span className="ade-own-folder-name">{folder.name}</span>
          <span className="ade-own-status">{folder.writable ? t('hosts.editable') : t('hosts.readOnly')}</span>
        </div>
      ))}
      <p className="ade-own-hint">{t('hosts.desktopHint')}</p>
      <a className="ade-own-open" href={href}>
        <ExternalLink size={12} strokeWidth={1.8} />
        {t('hosts.openDesktop')}
      </a>
    </div>
  );
}

function ComputerRow({ computer }: { computer: OwnComputer }) {
  const [open, setOpen] = useState(false);
  const Icon = computer.platform === 'darwin' ? Laptop : Monitor;
  return (
    <div className="ade-own-computer" data-online={computer.online ? 'true' : 'false'}>
      <button type="button" className="ade-own-row" aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span className="ade-own-icon">
          <Icon size={15} strokeWidth={1.6} />
          <span className="ade-own-dot" aria-hidden />
        </span>
        <span className="ade-own-text">
          <span className="ade-own-name">{computer.name}</span>
          <ComputerStatus computer={computer} />
        </span>
        <ChevronRight size={13} strokeWidth={1.8} className="ade-own-chevron" />
      </button>
      {open && <ComputerFolders computer={computer} />}
    </div>
  );
}

export function OwnComputersSection({
  query = '',
  read,
}: {
  query?: string;
  /** Tests hand in their own reader. */
  read?: Parameters<typeof useOwnComputers>[0];
}) {
  const { t } = useAdeI18n();
  const { computers, failed } = useOwnComputers(read);
  const needle = query.trim().toLowerCase();
  const shown = needle
    ? computers.filter(c => c.name.toLowerCase().includes(needle) || c.folders.some(f => f.name.toLowerCase().includes(needle)))
    : computers;
  if (shown.length === 0 && !(failed && !needle && computers.length === 0)) return null;
  return (
    <section className="ade-own-section" aria-label={t('hosts.title')}>
      <div className="ade-own-title">{t('hosts.title')}</div>
      {failed && computers.length === 0 && <p className="ade-own-hint">{t('hosts.unavailable')}</p>}
      {shown.map(computer => (
        <ComputerRow key={computer.id} computer={computer} />
      ))}
    </section>
  );
}
