/**
 * Per cloud computer: which CLIs are installed and signed in, read from the
 * cloud computer's PuppyOne Host capabilities endpoint (step 17c).
 *
 * Sign-in for cloud CLIs happens in the PuppyOne Desktop App's terminal;
 * web ADE reflects Host capability status and refreshes on demand.
 */
import { createContext, useContext, useEffect, useSyncExternalStore } from 'react';
import { cloudCliCatalog, discoverAgents, type CliAgentId, type DiscoveredCli } from './api';
import { EMPTY_BYO_PROJECT, type ByoProjectState } from './readiness';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class ByoStore {
  private projects = new Map<string, ByoProjectState>();
  private listeners = new Set<() => void>();
  private refreshing = new Map<string, { wake: boolean; task: Promise<void> }>();

  constructor(private readonly prepare?: (projectId: string) => Promise<unknown>) {}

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

  /** Menus and saved chats are passive. Only a confirmed send may request wake. */
  refresh(projectId: string, opts: { force?: boolean; wake?: boolean } = {}): Promise<void> {
    const running = this.refreshing.get(projectId);
    if (running) return opts.wake && !running.wake ? running.task.then(() => this.refresh(projectId, opts)) : running.task;
    if (!opts.force && !opts.wake && this.get(projectId).discovered) return Promise.resolve();
    const task = (async () => {
      this.patch(projectId, { loading: true, lastError: null });
      try {
        if (opts.wake) await this.prepare?.(projectId);
        const [{ found, hostedModels, listed }, allowed] = await Promise.all([
          discoverAgents(projectId, opts.wake, opts.force), cloudCliCatalog(projectId),
        ]);
        const catalog = listed ? allowed.filter(id => found.some(cli => cli.id === id)) : allowed;
        const clis: Partial<Record<CliAgentId, DiscoveredCli>> = {};
        for (const cli of found) if (catalog.includes(cli.id)) clis[cli.id] = cli;
        this.patch(projectId, { catalog, clis, hostedModels, discovered: true });
      } catch (error) {
        this.patch(projectId, { lastError: message(error), clis: {}, catalog: [], hostedModels: undefined, discovered: false });
      } finally {
        this.patch(projectId, { loading: false });
        this.refreshing.delete(projectId);
      }
    })();
    this.refreshing.set(projectId, { wake: !!opts.wake, task });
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

/** Standalone component fallback. ADE provides a separate instance per signed-in account. */
export const byoStore = new ByoStore();
export const ByoStoreContext = createContext(byoStore);
export const useByoStore = () => useContext(ByoStoreContext);

/** One cloud computer's CLI readiness state; discovers on first use. */
export function useByoProject(projectId: string | null | undefined, discover = false): ByoProjectState {
  const byoStore = useByoStore();
  const state = useSyncExternalStore(
    byoStore.subscribe,
    () => (projectId ? byoStore.get(projectId) : EMPTY_BYO_PROJECT),
    () => EMPTY_BYO_PROJECT,
  );
  useEffect(() => {
    if (projectId && discover) void byoStore.refresh(projectId);
  }, [byoStore, discover, projectId]);
  return state;
}
