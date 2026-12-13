import { useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { AgentBench } from '@/features/ade/bench/AgentBench';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';
import { AdeMachinePool } from '@/features/ade/store/machinePool';
import { setAdeLanguage } from '@/lib/workspacePreferences';
import { appendReply, runtime } from './ade.ports';
import { checkLayout } from './ade-layout';
import { session } from '../agent/fixtures';
import '@/app/globals.css';
import '@/features/ade/ade.css';

Object.assign(window, { checkAdeLayout: checkLayout, appendReply });
const options = new URLSearchParams(location.search);
const dark = options.has('dark');
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.initialTheme = dark ? 'dark' : 'light';
setAdeLanguage(options.has('zh') ? 'zh' : 'en');
const library = new AdeLibraryStore(`layout-${options.get('scope') || crypto.randomUUID()}`);
const pool = new AdeMachinePool(library);
library.mergeRemoteSessions('project-1', [session]);
const card = library.getSnapshot().cards[0]!;
library.selectCard(card.id);
const count = options.has('six') ? 6 : Number(options.has('split')) + 1;
for (let n = 2; n <= count; n++) {
  const source = library.getSnapshot().cards[0]!.sessions[Math.floor(n / 2) - 1]!;
  const pane = library.splitSession(card.id, source.id, n <= 2 ? 'horizontal' : 'vertical')!;
  library.bindRemoteSession(card.id, pane.id, { remoteSessionId: `session-${n}`, agentId: 'agent-1', title: `Pane ${n}` });
}
Object.assign(runtime, { library, pool, userId: 'me', dark, machines: [{ id: 'project-1', name: 'Computer', canRun: true }] });

function Fixture() {
  const state = useSyncExternalStore(library.subscribe, library.getSnapshot);
  useSyncExternalStore(pool.subscribe, pool.getSnapshot);
  runtime.libraryState = state;
  runtime.activeCard = state.cards[0];
  return <div className="ade-shell"><AgentBench /></div>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
