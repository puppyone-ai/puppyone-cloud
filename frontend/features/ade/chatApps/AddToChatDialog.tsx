'use client';

/**
 * "Add to chat" on a Cloud Machine (web twin of the desktop's Cloud Agents
 * "Add" flow): the apps this Cloud offers across the top, then that app's
 * steps. Slack picks a channel here; Telegram and WeCom wait for the chat to
 * knock and the manager lets it in.
 */
import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { CheckCircle2, X } from 'lucide-react';
import { preopenedPage } from '../browserTab';
import { useAdeI18n } from '../i18n';
import { AdeSpinner } from '../loading/AdeLoadingMark';
import type { ChatConversation, ChatPlatform } from './api';
import { ChatAddFlow, type ChatAddState } from './addFlow';
import { CopyLine, ErrorLine, Hint, LapsedRow, PlatformMark, Step, WaitingRow, usePlatformName } from './chatParts';
import { SlackSteps } from './SlackSteps';
import './chatApps.css';
import { isComposingKey } from '../keys';

export interface AddToChatTarget {
  projectId: string;
  platform: ChatPlatform | null;
}

export function AddToChatDialog({
  target,
  machineName,
  onClose,
  flowFactory,
}: {
  target: AddToChatTarget;
  machineName: string;
  onClose: () => void;
  /** Tests hand in a flow with a fake API. */
  flowFactory?: (target: AddToChatTarget) => ChatAddFlow;
}) {
  const { t } = useAdeI18n();
  const title = target.platform === 'slack' ? t('chat.slackConnect') : t('chat.addToChat');
  const flow = useMemo(
    () => flowFactory?.(target) ?? new ChatAddFlow(target.projectId, target.platform),
    // A new machine or app is a new flow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [target.projectId, target.platform],
  );
  useEffect(() => {
    void flow.load();
    return () => flow.dispose();
  }, [flow]);
  const state = useSyncExternalStore(flow.subscribe, flow.getSnapshot, flow.getSnapshot);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isComposingKey(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return (
    <div className="ade-modal-backdrop" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="ade-chat-dialog"
        onClick={e => e.stopPropagation()}
      >
        <header className="ade-chat-dialog-head">
          <div className="ade-chat-dialog-titles">
            <h3 className="ade-chat-dialog-title">{title}</h3>
            <span className="ade-chat-dialog-sub">{machineName}</span>
          </div>
          <button type="button" className="ade-chat-close" aria-label={t('close')} onClick={onClose}>
            <X size={15} strokeWidth={1.8} />
          </button>
        </header>
        <PlatformTabs flow={flow} state={state} />
        <div className="ade-chat-dialog-body">
          <FlowBody flow={flow} state={state} onClose={onClose} />
        </div>
      </div>
    </div>
  );
}

function PlatformTabs({ flow, state }: { flow: ChatAddFlow; state: ChatAddState }) {
  const name = usePlatformName();
  if (state.platforms.length < 2 || !state.canManage) return null;
  return (
    <div className="ade-chat-tabs" role="tablist">
      {state.platforms.map(platform => (
        <button
          key={platform}
          type="button"
          role="tab"
          aria-selected={state.platform === platform}
          className="ade-chat-tab"
          data-active={state.platform === platform ? 'true' : undefined}
          onClick={() => void flow.choose(platform)}
        >
          <PlatformMark platform={platform} size={14} />
          {name(platform)}
        </button>
      ))}
    </div>
  );
}

function FlowBody({ flow, state, onClose }: { flow: ChatAddFlow; state: ChatAddState; onClose: () => void }) {
  const { t } = useAdeI18n();
  if (!state.known) {
    return (
      <div className="ade-chat-list-note">
        <AdeSpinner size={12} ariaLabel="" />
        {t('chat.loading')}
      </div>
    );
  }
  if (state.platforms.length === 0) return <Hint>{t('chat.off')}</Hint>;
  if (!state.canManage) return <Hint>{t('chat.onlyManagers')}</Hint>;
  const { stage } = state;
  if (stage.kind === 'in') return <ChatIn flow={flow} chat={stage.chat} onClose={onClose} />;
  if (stage.kind === 'knocked') return <KnockCard flow={flow} state={state} chat={stage.chat} />;
  return (
    <>
      {state.turnedAway && <Hint>{t('chat.turnedAway', { chat: state.turnedAway })}</Hint>}
      {state.platform === 'slack' && <SlackSteps flow={flow} state={state} />}
      {state.platform === 'telegram' && <TelegramSteps flow={flow} state={state} />}
      {state.platform === 'wecom' && <WecomSteps flow={flow} state={state} />}
    </>
  );
}

function askHint(flow: ChatAddFlow, chat: ChatConversation, t: ReturnType<typeof useAdeI18n>['t']) {
  const mention = flow.mention(chat.platform);
  if (chat.chat_kind === 'dm') return t('chat.direct');
  if (chat.platform === 'slack') return t('chat.mentionSlack', { mention });
  return t('chat.mention', { mention });
}

function ChatIn({ flow, chat, onClose }: { flow: ChatAddFlow; chat: ChatConversation; onClose: () => void }) {
  const { t } = useAdeI18n();
  return (
    <div className="ade-chat-in">
      <CheckCircle2 size={28} strokeWidth={1.6} className="ade-chat-in-mark" />
      <h4 className="ade-chat-in-title">{t('chat.agentIn', { chat: chat.display_name })}</h4>
      <Hint>{askHint(flow, chat, t)}</Hint>
      <div className="ade-chat-actions">
        <button type="button" className="ade-btn ade-btn-secondary" onClick={() => void flow.addAnother()}>
          {t('chat.addAnother')}
        </button>
        <button type="button" className="ade-btn ade-btn-primary" onClick={onClose}>
          {t('chat.done')}
        </button>
      </div>
    </div>
  );
}

function KnockCard({ flow, state, chat }: { flow: ChatAddFlow; state: ChatAddState; chat: ChatConversation }) {
  const { t } = useAdeI18n();
  return (
    <div className="ade-chat-knock">
      <div className="ade-chat-knock-head">
        <PlatformMark platform={chat.platform} size={18} />
        <span>{t('chat.wantsJoin', { chat: chat.display_name })}</span>
      </div>
      {chat.knock_hint && <code className="ade-chat-knock-code">{chat.knock_hint}</code>}
      <Hint>{t('chat.onlyYou')}</Hint>
      <ErrorLine error={state.error} mention={flow.mention(chat.platform)} />
      <div className="ade-chat-actions">
        <button
          type="button"
          className="ade-btn ade-btn-secondary"
          disabled={state.deciding}
          onClick={() => void flow.decide(false)}
        >
          {t('chat.deny')}
        </button>
        <button
          type="button"
          className="ade-btn ade-btn-primary"
          disabled={state.deciding}
          onClick={() => void flow.decide(true)}
        >
          {t('chat.allow')}
        </button>
      </div>
    </div>
  );
}

function TelegramSteps({ flow, state }: { flow: ChatAddFlow; state: ChatAddState }) {
  const { t } = useAdeI18n();
  const open = (group: boolean) => {
    const page = preopenedPage();
    void flow.telegramOpen(group, url => page.open(url)).finally(() => page.closeIfUnused());
  };
  return (
    <Step n={1} title={t('chat.telegramStep')}>
      <Hint>{t('chat.telegramHint')}</Hint>
      <div className="ade-chat-actions">
        <button type="button" className="ade-btn ade-btn-primary" disabled={state.busy} onClick={() => open(true)}>
          <PlatformMark platform="telegram" size={14} />
          {t('chat.toGroup')}
        </button>
        <button type="button" className="ade-btn ade-btn-secondary" disabled={state.busy} onClick={() => open(false)}>
          {t('chat.toSelf')}
        </button>
      </div>
      {state.stage.kind === 'waiting' && (
        <>
          <WaitingRow label={t('chat.waitingChat')} deadline={state.deadline} />
          <Hint>{t('chat.knockHint')}</Hint>
        </>
      )}
      {state.stage.kind === 'lapsed' && (
        <LapsedRow line={t('chat.expired')} button={t('chat.newLink')} onRetry={() => void flow.renew()} />
      )}
      <ErrorLine error={state.error} mention={flow.mention('telegram')} />
    </Step>
  );
}

function WecomBotForm({ flow, state }: { flow: ChatAddFlow; state: ChatAddState }) {
  const { t } = useAdeI18n();
  const [botId, setBotId] = useState('');
  const [secret, setSecret] = useState('');
  const bot = flow.wecomBot();
  return (
    <form
      className="ade-chat-form"
      onSubmit={e => {
        e.preventDefault();
        void flow.wecomConnect(botId, secret).then(() => setSecret(''));
      }}
    >
      <Hint>{t('chat.wecomHint')}</Hint>
      <input
        className="ade-chat-input"
        value={botId}
        placeholder={t('chat.botId')}
        aria-label={t('chat.botId')}
        autoComplete="off"
        onChange={e => setBotId(e.target.value)}
      />
      <input
        className="ade-chat-input"
        type="password"
        value={secret}
        placeholder={t('chat.secret')}
        aria-label={t('chat.secret')}
        autoComplete="off"
        onChange={e => setSecret(e.target.value)}
      />
      <Hint>{t('chat.wecomNote')}</Hint>
      <div className="ade-chat-actions">
        {bot && (
          <button type="button" className="ade-btn ade-btn-secondary" disabled={state.busy} onClick={() => void flow.wecomUseBot()}>
            {t('chat.useBot', { name: bot.display_name })}
          </button>
        )}
        <button type="submit" className="ade-btn ade-btn-primary" disabled={state.busy || !botId.trim() || !secret.trim()}>
          {t('chat.connect')}
        </button>
      </div>
    </form>
  );
}

function WecomSteps({ flow, state }: { flow: ChatAddFlow; state: ChatAddState }) {
  const { t } = useAdeI18n();
  const { stage } = state;
  const code = state.started?.code ?? null;
  const connected = stage.kind === 'waiting' || stage.kind === 'lapsed';
  return (
    <>
      <Step n={1} title={connected ? t('chat.botConnected') : t('chat.wecomStep')} done={connected}>
        {stage.kind === 'add' && <WecomBotForm flow={flow} state={state} />}
        {stage.kind === 'connecting' && <WaitingRow label={t('chat.connecting')} deadline={0} />}
        {!connected && <ErrorLine error={state.error} mention={flow.mention('wecom')} />}
      </Step>
      <Step n={2} title={t('chat.codeStep')}>
        {stage.kind === 'waiting' && code && (
          <>
            <CopyLine text={code} big />
            <Hint>{t('chat.codeHint')}</Hint>
            <WaitingRow label={t('chat.waitingChat')} deadline={state.deadline} />
          </>
        )}
        {stage.kind === 'lapsed' && (
          <LapsedRow line={t('chat.expired')} button={t('chat.newLink')} onRetry={() => void flow.renew()} />
        )}
      </Step>
    </>
  );
}
