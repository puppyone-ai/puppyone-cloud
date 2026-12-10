'use client';

/** Small pieces the "Add to chat" steps share. */
import React, { useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import { AdeSpinner } from '../loading/AdeLoadingMark';
import { useAdeI18n, type AdeMessageKey } from '../i18n';
import type { ChatPlatform } from './api';
import type { FlowError } from './addFlow';

const LOGOS: Record<ChatPlatform, string> = {
  telegram: '/icons/chat-apps/telegram.svg',
  slack: '/icons/chat-apps/slack.png',
  wecom: '/icons/chat-apps/wecom.png',
};

const PLATFORM_NAMES: Record<ChatPlatform, string> = { telegram: 'Telegram', slack: 'Slack', wecom: 'WeCom' };

export function usePlatformName() {
  const { t } = useAdeI18n();
  // The apps' own names, untranslated — except WeCom, which is 企业微信 in Chinese.
  return (platform: ChatPlatform) => (platform === 'wecom' ? t('chat.wecomName') : PLATFORM_NAMES[platform]);
}

export function PlatformMark({ platform, size = 16 }: { platform: ChatPlatform; size?: number }) {
  return <img src={LOGOS[platform]} alt="" width={size} height={size} className="ade-chat-mark" />;
}

const ERROR_KEYS: Record<Exclude<FlowError, 'channelPrivate'>, AdeMessageKey> = {
  failed: 'chat.failed',
  notManager: 'chat.onlyManagers',
  slackNotAdded: 'chat.slackFailed',
  channelTaken: 'chat.channelTaken',
  channelArchived: 'chat.channelArchived',
  slackReconnect: 'chat.slackPickReconnect',
  slackBusy: 'chat.slackBusy',
  wecomRejected: 'chat.wecomRejected',
  wecomElsewhere: 'chat.wecomElsewhere',
  wecomTaken: 'chat.wecomTaken',
};

export function ErrorLine({ error, mention }: { error: FlowError | null; mention: string }) {
  const { t } = useAdeI18n();
  if (!error) return null;
  const text = error === 'channelPrivate' ? t('chat.channelPrivate', { mention }) : t(ERROR_KEYS[error]);
  return (
    <p className="ade-chat-error" role="alert">
      {text}
    </p>
  );
}

export function Step({
  n,
  title,
  done,
  children,
}: {
  n: number | null;
  title: string;
  done?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <section className="ade-chat-step" data-done={done ? 'true' : undefined}>
      <div className="ade-chat-step-head">
        {n !== null && (
          <span className="ade-chat-step-n" aria-hidden>
            {done ? <Check size={11} strokeWidth={2.4} /> : n}
          </span>
        )}
        <span className="ade-chat-step-title">{title}</span>
      </div>
      {children && <div className="ade-chat-step-body">{children}</div>}
    </section>
  );
}

function useSecondsLeft(deadline: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!deadline) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [deadline]);
  return Math.max(0, Math.floor((deadline - now) / 1000));
}

export function WaitingRow({ label, deadline }: { label: string; deadline: number }) {
  const { t } = useAdeI18n();
  const left = useSecondsLeft(deadline);
  return (
    <div className="ade-chat-waiting" role="status">
      <AdeSpinner size={12} ariaLabel="" />
      <span className="ade-chat-waiting-label">{label}</span>
      {deadline > 0 && (
        <span className="ade-chat-waiting-time">
          {t('chat.minutesLeft', { m: Math.floor(left / 60), s: String(left % 60).padStart(2, '0') })}
        </span>
      )}
    </div>
  );
}

export function LapsedRow({ line, button, onRetry }: { line: string; button: string; onRetry: () => void }) {
  return (
    <div className="ade-chat-lapsed">
      <span>{line}</span>
      <button type="button" className="ade-btn ade-btn-primary ade-btn-sm" onClick={onRetry}>
        {button}
      </button>
    </div>
  );
}

export function CopyLine({ text, big }: { text: string; big?: boolean }) {
  const { t } = useAdeI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div className="ade-chat-copy" data-big={big ? 'true' : undefined}>
      <code>{text}</code>
      <button
        type="button"
        className="ade-btn ade-btn-secondary ade-btn-sm"
        onClick={() => {
          void navigator.clipboard?.writeText(text).then(() => setCopied(true));
        }}
      >
        {copied ? t('chat.copied') : t('chat.copy')}
      </button>
    </div>
  );
}

export function Hint({ children }: { children: React.ReactNode }) {
  return <p className="ade-chat-hint">{children}</p>;
}
