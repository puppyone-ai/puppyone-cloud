/**
 * Per cloud computer: which CLIs are installed and signed in, read from the
 * cloud computer's PuppyOne Host capabilities endpoint (step 17c).
 *
 * Sign-in for cloud CLIs happens in the PuppyOne Desktop App's terminal;
 * web ADE reflects Host capability status and refreshes on demand.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { cloudCliCatalog, discoverClis, type CliAgentId, type DiscoveredCli } from './api';
import { EMPTY_BYO_PROJECT, type ByoProjectState } from './readiness';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class ByoStore {
  private projects = new Map<string, ByoProjectState>();
  private listeners = new Set<() => void>();
  private refreshing = new Map<string, Promise<void>>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  get(projectId: string): ByoProjectState {
    return this.projects.get(projectId) ?? EMPTY_BYO_PROJECT;
  }

  private patch(projectId: string, patch: Partial<ByoProjectState>) {
    this.projects.set(projectId, { ...this.get(projectId), ...patch });
    for (const listener of this.listeners) listener();
  }

  /** Wakes the cloud computer via the Host proxy and reads CLI capabilities. */
  refresh(projectId: string, opts: { force?: boolean } = {}): Promise<void> {
    const running = this.refreshing.get(projectId);
    if (running) return running;
    if (!opts.force && this.get(projectId).discovered) return Promise.resolve();
    const task = (async () => {
      this.patch(projectId, { loading: true, lastError: null });
      try {
        const [found, catalog] = await Promise.all([discoverClis(projectId), cloudCliCatalog(projectId)]);
        const clis: Partial<Record<CliAgentId, DiscoveredCli>> = {};
        for (const cli of found) clis[cli.id] = cli;
        this.patch(projectId, { catalog, clis, discovered: true });
      } catch (error) {
        this.patch(projectId, { lastError: message(error), clis: {}, catalog: [], discovered: false });
      } finally {
        this.patch(projectId, { loading: false });
        this.refreshing.delete(projectId);
      }
    })();
    this.refreshing.set(projectId, task);
    return task;
  }

  cancelSignIn(projectId: string) {
    this.patch(projectId, { authInFlight: null, lastError: null, installing: null });
  }

  clearError(projectId: string) {
    this.patch(projectId, { lastError: null });
  }

  /** Tests only. */
  resetForTests() {
    this.projects.clear();
    this.refreshing.clear();
  }
}

export const byoStore = new ByoStore();

/** One cloud computer's CLI readiness state; discovers on first use. */
export function useByoProject(projectId: string | null | undefined, discover = false): ByoProjectState {
  const state = useSyncExternalStore(
    byoStore.subscribe,
    () => (projectId ? byoStore.get(projectId) : EMPTY_BYO_PROJECT),
    () => EMPTY_BYO_PROJECT,
  );
  useEffect(() => {
    if (projectId && discover) void byoStore.refresh(projectId);
  }, [discover, projectId]);
  return state;
}
