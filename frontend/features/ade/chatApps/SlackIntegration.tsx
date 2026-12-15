'use client';

import React, { useEffect, useState } from 'react';
import { ModalPortal } from '@/components/ui/ModalPortal';
import { APP_Z_INDEX } from '@/lib/zIndex';
import { useAdeI18n } from '../i18n';
import { AddToChatDialog } from './AddToChatDialog';
import { chatAppsApi, type ChatsOverview } from './api';
import { PlatformMark } from './chatParts';

type Computer = { id: string; name: string };

/** Project scope is required before OAuth: a workspace installation belongs to its organization. */
export function SlackIntegration({ machines, current }: { machines: readonly Computer[]; current?: string }) {
  const { t } = useAdeI18n();
  const [selected, select] = useState(current);
  const machine = machines.find(m => m.id === selected) ?? machines[0];
  if (!machine) return null;
  return (
    <section className="ade-slack-settings" aria-label="Slack">
      <div className="ade-slack-row"><PlatformMark platform="slack" /><strong>Slack</strong></div>
      <p>{t('chat.slackDescription')}</p>
      <label className="ade-slack-row">
        {t('chat.slackComputer')}
        <select className="ade-chat-select" value={machine.id} onChange={e => select(e.target.value)}>
          {machines.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
      </label>
      <Channels key={machine.id} machine={machine} />
    </section>
  );
}

function Channels({ machine }: { machine: Computer }) {
  const { t } = useAdeI18n();
  const [overview, setOverview] = useState<ChatsOverview | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let live = true;
    setFailed(false);
    void chatAppsApi.chats(machine.id).then(value => {
      if (live) setOverview(value);
    }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [machine.id, revision]);

  async function remove(id: string, chat: string) {
    if (removing || !window.confirm(t('chat.slackConfirm', { chat }))) return;
    setRemoving(true);
    try {
      await chatAppsApi.remove(machine.id, id);
      refresh(n => n + 1);
    } catch {
      setFailed(true);
    } finally {
      setRemoving(false);
    }
  }

  if (failed) return <div role="alert">{t('chat.failed')} <button className="ade-btn ade-btn-quiet" onClick={() => refresh(n => n + 1)}>{t('chat.tryAgain')}</button></div>;
  if (!overview) return <p>{t('chat.loading')}</p>;
  if (!overview.platforms.includes('slack')) return <p>{t('chat.off')}</p>;
  if (!overview.can_manage) return <p>{t('chat.onlyManagers')}</p>;
  return (
    <>
      {overview.conversations.filter(c => c.platform === 'slack' && c.state === 'active').map(c => (
        <div className="ade-slack-row" key={c.id}>
          <span>{c.workspace_name && `${c.workspace_name} · `}{c.display_name}</span>
          <button type="button" className="ade-btn ade-btn-quiet ade-btn-sm" disabled={removing}
            onClick={() => void remove(c.id, c.display_name)}>{t('chat.slackRemove')}</button>
        </div>
      ))}
      <div><button type="button" className="ade-btn ade-btn-secondary ade-btn-sm" disabled={removing}
        onClick={() => setAdding(true)}>{t('chat.slackConnect')}</button></div>
      {adding && (
        <ModalPortal>
          <div style={{ position: 'fixed', inset: 0, zIndex: APP_Z_INDEX.modalNested }}>
            <AddToChatDialog target={{ projectId: machine.id, platform: 'slack' }} machineName={machine.name}
              onClose={() => { setAdding(false); refresh(n => n + 1); }} />
          </div>
        </ModalPortal>
      )}
    </>
  );
}
