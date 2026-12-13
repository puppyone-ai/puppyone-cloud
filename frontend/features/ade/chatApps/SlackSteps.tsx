'use client';

/**
 * Slack in "Add to chat": add it to a workspace once (in the browser), then
 * pick a channel here, say who may ask, and one press puts the Agent in —
 * no line to copy and no knock to answer (desktop `slack_channels.rs`).
 */
import React, { useState } from 'react';
import { LockKeyhole, Search } from 'lucide-react';
import { preopenedPage } from '../browserTab';
import { useAdeI18n } from '../i18n';
import { AdeSpinner } from '../loading/AdeLoadingMark';
import type { SlackChannel, WhoCanAsk } from './api';
import { matchingChannels, seat, type ChatAddFlow, type ChatAddState } from './addFlow';
import { CopyLine, ErrorLine, Hint, LapsedRow, PlatformMark, Step, WaitingRow } from './chatParts';

/** The order Slack offers them in. */
const WHO_CHOICES: readonly WhoCanAsk[] = ['members', 'owner', 'anyone'];
const ADD_WORKSPACE = '__add';

function withPage(run: (open: (url: string) => void) => Promise<void>) {
  const page = preopenedPage();
  void run(url => page.open(url)).finally(() => page.closeIfUnused());
}

export function SlackSteps({ flow, state }: { flow: ChatAddFlow; state: ChatAddState }) {
  if (state.stage.kind === 'pick') return <SlackPicker flow={flow} state={state} />;
  if (state.legacy && state.connection) return <SlackInvite flow={flow} state={state} />;
  return <SlackAdd flow={flow} state={state} />;
}

function SlackAdd({ flow, state }: { flow: ChatAddFlow; state: ChatAddState }) {
  const { t } = useAdeI18n();
  const { stage } = state;
  return (
    <Step n={1} title={t('chat.slackStep')}>
      {stage.kind === 'add' && (
        <>
          <Hint>{t('chat.slackHint')}</Hint>
          <div className="ade-chat-actions">
            <button
              type="button"
              className="ade-btn ade-btn-primary"
              disabled={state.busy}
              onClick={() => withPage(open => flow.slackAdd(open))}
            >
              <PlatformMark platform="slack" size={14} />
              {t('chat.addSlack')}
            </button>
          </div>
        </>
      )}
      {stage.kind === 'installing' && (
        <>
          <WaitingRow label={t('chat.waitingSlack')} deadline={state.deadline} />
          <Hint>{t('chat.finishBrowser')}</Hint>
        </>
      )}
      {stage.kind === 'lapsed' && (
        <LapsedRow line={t('chat.slackFailed')} button={t('chat.tryAgain')} onRetry={() => void flow.renew()} />
      )}
      {stage.kind !== 'lapsed' && <ErrorLine error={state.error} mention={flow.mention('slack')} />}
    </Step>
  );
}

/** An older Cloud without the channel list: the invite line, then the knock. */
function SlackInvite({ flow, state }: { flow: ChatAddFlow; state: ChatAddState }) {
  const { t } = useAdeI18n();
  const invite = state.started?.invite ?? `/invite ${flow.mention('slack')}`;
  return (
    <Step n={1} title={t('chat.inviteStep')}>
      <Hint>{t('chat.inviteHint')}</Hint>
      <CopyLine text={invite} />
      {state.stage.kind === 'waiting' && <WaitingRow label={t('chat.waitingChannel')} deadline={state.deadline} />}
      {state.stage.kind === 'lapsed' && (
        <LapsedRow line={t('chat.expired')} button={t('chat.newLink')} onRetry={() => void flow.renew()} />
      )}
      <ErrorLine error={state.error} mention={flow.mention('slack')} />
    </Step>
  );
}

function WorkspaceSwitch({ flow, state }: { flow: ChatAddFlow; state: ChatAddState }) {
  const { t } = useAdeI18n();
  const workspaces = flow.slackWorkspaces();
  return (
    <select
      className="ade-chat-select"
      aria-label={t('chat.switchWorkspace')}
      value={state.connection?.id ?? ''}
      disabled={state.busy}
      onChange={e => {
        const value = e.target.value;
        if (value === ADD_WORKSPACE) withPage(open => flow.slackInstall(open));
        else void flow.slackSwitch(value);
      }}
    >
      {workspaces.map(w => (
        <option key={w.id} value={w.id}>
          {w.display_name}
        </option>
      ))}
      <option value={ADD_WORKSPACE}>{t('chat.addWorkspace')}</option>
    </select>
  );
}

function ReconnectBanner({ flow, state }: { flow: ChatAddFlow; state: ChatAddState }) {
  const { t } = useAdeI18n();
  const missing = (state.channels?.missing_scopes.length ?? 0) > 0 || state.error === 'slackReconnect';
  if (!missing) return null;
  return (
    <div className="ade-chat-reconnect">
      <span>{t('chat.slackPickReconnect')}</span>
      <button
        type="button"
        className="ade-btn ade-btn-secondary ade-btn-sm"
        disabled={state.busy}
        onClick={() => withPage(open => flow.slackInstall(open))}
      >
        {t('chat.reconnectSlack')}
      </button>
    </div>
  );
}

function SeatLabel({ channel }: { channel: SlackChannel }) {
  const { t } = useAdeI18n();
  const at = seat(channel);
  if (at.kind === 'here') return <span className="ade-chat-seat">{t('chat.alreadyHere')}</span>;
  if (at.kind === 'elsewhere') return <span className="ade-chat-seat">{t('chat.otherProject')}</span>;
  if (at.members === null) return null;
  return <span className="ade-chat-seat">{t('chat.people', { n: at.members })}</span>;
}

function ChannelRow({ channel, picked, onPick }: { channel: SlackChannel; picked: boolean; onPick: () => void }) {
  const free = seat(channel).kind === 'free';
  return (
    <button
      type="button"
      role="radio"
      aria-checked={picked}
      className="ade-chat-channel"
      data-picked={picked ? 'true' : undefined}
      disabled={!free}
      onClick={onPick}
    >
      <span className="ade-chat-channel-hash">{channel.private ? <LockKeyhole size={12} strokeWidth={1.8} /> : '#'}</span>
      <span className="ade-chat-channel-name">{channel.name}</span>
      <SeatLabel channel={channel} />
    </button>
  );
}

function ChannelList({ flow, state, query }: { flow: ChatAddFlow; state: ChatAddState; query: string }) {
  const { t } = useAdeI18n();
  const listed = state.channels;
  if (!listed && state.busy) {
    return (
      <div className="ade-chat-list-note">
        <AdeSpinner size={12} ariaLabel="" />
        {t('chat.readingChannels')}
      </div>
    );
  }
  if (!listed) {
    return state.error ? (
      <LapsedRow line={t('chat.failed')} button={t('chat.tryAgain')} onRetry={() => void flow.pick()} />
    ) : null;
  }
  const shown = matchingChannels(listed.channels, query);
  if (shown.length === 0) {
    return (
      <div className="ade-chat-list-note">{t(listed.channels.length === 0 ? 'chat.noChannels' : 'chat.noChannelMatch')}</div>
    );
  }
  return (
    <div className="ade-chat-channels" role="radiogroup" aria-label={t('chat.pickStep')}>
      {shown.map(channel => (
        <ChannelRow
          key={channel.id}
          channel={channel}
          picked={state.channel === channel.id}
          onPick={() => flow.selectChannel(channel.id)}
        />
      ))}
    </div>
  );
}

const WHO_KEYS = { members: 'chat.members', owner: 'chat.onlyMe', anyone: 'chat.anyone' } as const;

function WhoRow({ flow, state, chatName }: { flow: ChatAddFlow; state: ChatAddState; chatName: string | null }) {
  const { t } = useAdeI18n();
  let hint: string | null = null;
  if (chatName && state.who === 'members') hint = t('chat.membersHint', { chat: chatName });
  else if (chatName && state.who === 'anyone') hint = t('chat.anyoneHint', { chat: chatName });
  else if (chatName) hint = t('chat.ownerHint');
  return (
    <div className="ade-chat-who">
      <div className="ade-chat-who-text">
        <span>{t('chat.who')}</span>
        {hint && <Hint>{hint}</Hint>}
      </div>
      <select
        className="ade-chat-select"
        aria-label={t('chat.who')}
        value={state.who}
        disabled={state.busy}
        onChange={e => flow.pickWho(e.target.value as WhoCanAsk)}
      >
        {WHO_CHOICES.map(who => (
          <option key={who} value={who}>
            {t(WHO_KEYS[who])}
          </option>
        ))}
      </select>
    </div>
  );
}

function SlackPicker({ flow, state }: { flow: ChatAddFlow; state: ChatAddState }) {
  const { t, lang } = useAdeI18n();
  const [query, setQuery] = useState('');
  const mention = flow.mention('slack');
  const workspace = state.channels?.workspace_name || state.connection?.display_name || '';
  const picked = state.channels?.channels.find(c => c.id === state.channel) ?? null;
  const chatName = picked ? `#${picked.name}` : null;
  const canPut = Boolean(picked && seat(picked).kind === 'free' && !state.busy);
  return (
    <div className="ade-chat-picker">
      <div className="ade-chat-picker-head">
        <PlatformMark platform="slack" size={22} />
        <span className="ade-chat-picker-workspace">{workspace}</span>
        <WorkspaceSwitch flow={flow} state={state} />
      </div>
      <ReconnectBanner flow={flow} state={state} />
      <label className="ade-chat-search">
        <Search size={13} strokeWidth={1.8} />
        <input
          type="search"
          value={query}
          placeholder={t('chat.searchChannels')}
          aria-label={t('chat.searchChannels')}
          onChange={e => setQuery(e.target.value)}
        />
      </label>
      <ChannelList flow={flow} state={state} query={query} />
      {state.channels && (
        <div className="ade-chat-list-foot">
          <Hint>{t('chat.privateHint', { mention })}</Hint>
          <button type="button" className="ade-btn ade-btn-quiet ade-btn-sm" disabled={state.busy} onClick={() => void flow.pick()}>
            {t('chat.refresh')}
          </button>
        </div>
      )}
      {state.channels && !state.channels.complete && <Hint>{t('chat.firstThousand')}</Hint>}
      <WhoRow flow={flow} state={state} chatName={chatName} />
      {state.channels && state.error !== 'slackReconnect' && <ErrorLine error={state.error} mention={mention} />}
      <div className="ade-chat-put">
        <Hint>{t('chat.putInNote')}</Hint>
        <button type="button" className="ade-btn ade-btn-primary" disabled={!canPut} onClick={() => void flow.bind(lang)}>
          {chatName ? t('chat.putIn', { chat: chatName }) : t('chat.pickStep')}
        </button>
      </div>
    </div>
  );
}
