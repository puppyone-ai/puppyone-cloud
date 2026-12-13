'use client';

import React, { useLayoutEffect, useRef, useState } from 'react';
import { Check, CircleAlert, Copy } from 'lucide-react';
import { useAdeI18n, type AdeMessageKey } from '../i18n';

type CopyStatus = 'idle' | 'pending' | 'copied' | 'failed';

/** Feedback belongs to exactly the bytes clicked, even inside a streaming fence. */
export function useCopyFeedback(text: string, action: AdeMessageKey) {
  const { t } = useAdeI18n();
  const [status, setStatus] = useState<CopyStatus>('idle');
  const attempt = useRef(0);
  const reset = useRef<number>();
  useLayoutEffect(() => {
    setStatus('idle');
    return () => {
      attempt.current += 1;
      window.clearTimeout(reset.current);
    };
  }, [text]);

  const copy = async () => {
    const id = ++attempt.current;
    window.clearTimeout(reset.current);
    setStatus('pending');
    let outcome: CopyStatus = 'copied';
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      outcome = 'failed';
    }
    if (attempt.current !== id) return;
    setStatus(outcome);
    reset.current = window.setTimeout(() => setStatus('idle'), 1600);
  };

  let label = t(action);
  if (status === 'copied') label = t('copied');
  if (status === 'failed') label = t('tr.copyFailed');
  const icon = (size: number) => {
    if (status === 'copied') return <Check size={size} strokeWidth={2} style={{ color: 'var(--po-success)' }} />;
    if (status === 'failed') return <CircleAlert size={size} style={{ color: 'var(--po-danger)' }} />;
    return <Copy size={size} strokeWidth={1.8} />;
  };
  return {
    label, icon, copied: status === 'copied', visible: status !== 'idle',
    props: { onClick: copy, disabled: status === 'pending', 'aria-label': label, title: label, 'aria-live': 'polite' as const },
  };
}
