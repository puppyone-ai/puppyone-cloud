'use client';

/**
 * Keeps the person's own computers fresh: read on mount, every 30 s while
 * the page is visible, and again when the window comes back into focus.
 * A Cloud without computers (404) or a sign-in that may not list them (403)
 * stops asking and shows nothing.
 */
import { useEffect, useState } from 'react';
import { listOwnComputers, type OwnComputer } from './hostsApi';

export const OWN_COMPUTERS_REFRESH_MS = 30_000;

export interface OwnComputersState {
  computers: OwnComputer[];
  failed: boolean;
}

export function useOwnComputers(read: () => Promise<OwnComputer[]> = listOwnComputers): OwnComputersState {
  const [state, setState] = useState<OwnComputersState>({ computers: [], failed: false });
  useEffect(() => {
    let live = true;
    let off = false;
    const refresh = () => {
      if (off || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
      read()
        .then(computers => live && setState({ computers, failed: false }))
        .catch((error: { status?: number }) => {
          if (!live) return;
          if (error?.status === 403 || error?.status === 404) {
            off = true;
            setState({ computers: [], failed: false });
          } else {
            setState(prev => ({ ...prev, failed: true }));
          }
        });
    };
    refresh();
    const timer = setInterval(refresh, OWN_COMPUTERS_REFRESH_MS);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [read]);
  return state;
}
