import '@/app/globals.css';
import './fonts.css';
import { createRoot } from 'react-dom/client';
import { SWRConfig } from 'swr';
import { AdeWorkspaceShell } from '@/features/ade/AdeWorkspaceShell';

// ?layout=computer_grid|default|... picks the sidebar layout; ?reset=1 starts as a first visit.
const params = new URLSearchParams(location.search);
if (params.get('reset') === '1') localStorage.clear();
// With no override, exercise the actual default and saved preferences.
const layout = params.get('layout');
if (layout) {
  const key = 'puppyone_workspace_preferences_v1';
  const prefs = JSON.parse(localStorage.getItem(key) || '{}');
  localStorage.setItem(key, JSON.stringify({ ...prefs, workspaceView: 'ade', leftSidebarLayout: layout }));
}

const root = document.documentElement;
const theme = params.get('theme') === 'light' ? 'light' : 'dark';
root.classList.toggle('dark', theme === 'dark');
root.dataset.initialTheme = theme;
root.style.colorScheme = theme;

createRoot(document.getElementById('root')!).render(
  <SWRConfig value={{ provider: () => new Map(), revalidateOnFocus: false }}>
    <AdeWorkspaceShell />
  </SWRConfig>,
);
