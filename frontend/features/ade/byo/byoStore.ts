/**
 * Per cloud computer: which CLIs are installed and signed in, and the one
 * sign-in in flight — the web twin of the desktop `agent_compute/store.rs` +
 * `setup_flow.rs`. One store per browser tab; components read it through
 * {@link useByoProject}.
 */
import { useEffect, useSyncExternalStore } from 'react';
import {
  authFinished,
  cliIsSignedIn,
  completeCliAuth,
  discoverClis,
  inspectCli,
  installCli,
  logoutCli,
  pollCliAuth,
  startCliAuth,
  type CliAgentId,
  type DiscoveredCli,
} from './api';
import { wakeAgentCompute } from './byoTurn';
import { EMPTY_BYO_PROJECT, preferredAuthMethod, type ByoProjectState } from './readiness';
import { sleep } from './turnTypes';

const AUTH_POLL_MS = 2_000;
const AUTH_TIMEOUT_MS = 15 * 60 * 1000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class ByoStore {
  private projects = new Map<string, ByoProjectState>();
  private listeners = new Set<() => void>();
  private refreshing = new Map<string, Promise<void>>();
  private authTokens = new Map<string, number>();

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

  private setCli(projectId: string, cli: DiscoveredCli) {
    this.patch(projectId, { clis: { ...this.get(projectId).clis, [cli.id]: cli } });
  }

  /** Wakes the VM, discovers the CLIs and reads models for the signed-in ones. */
  refresh(projectId: string, opts: { force?: boolean } = {}): Promise<void> {
    const running = this.refreshing.get(projectId);
    if (running) return running;
    if (!opts.force && this.get(projectId).discovered) return Promise.resolve();
    const task = (async () => {
      this.patch(projectId, { loading: true, lastError: null });
      try {
        await wakeAgentCompute(projectId);
        this.patch(projectId, { vmRunning: true });
        const found = await discoverClis(projectId);
        const clis: Partial<Record<CliAgentId, DiscoveredCli>> = {};
        for (const cli of found) clis[cli.id] = cli;
        this.patch(projectId, { clis, discovered: true });
        await Promise.all(
          found.filter(cliIsSignedIn).map(async cli => {
            const detailed = await inspectCli(projectId, cli.id).catch(() => null);
            if (detailed) this.setCli(projectId, detailed);
          }),
        );
      } catch (error) {
        this.patch(projectId, { lastError: message(error), discovered: true });
      } finally {
        this.patch(projectId, { loading: false });
        this.refreshing.delete(projectId);
      }
    })();
    this.refreshing.set(projectId, task);
    return task;
  }

  /** Re-reads one CLI (after sign-in). */
  async reinspect(projectId: string, cli: CliAgentId) {
    const detailed = await inspectCli(projectId, cli).catch(() => null);
    if (detailed) this.setCli(projectId, detailed);
  }

  /**
   * The one step the person takes: installs the CLI if needed, starts the
   * sign-in (device code when offered), opens the page, then waits for it.
   */
  async signIn(projectId: string, cli: CliAgentId, openPage: (url: string) => void = defaultOpen) {
    const token = (this.authTokens.get(projectId) ?? 0) + 1;
    this.authTokens.set(projectId, token);
    const current = () => this.authTokens.get(projectId) === token;
    this.patch(projectId, { lastError: null });
    try {
      if (!this.get(projectId).vmRunning) {
        this.patch(projectId, { loading: true });
        await wakeAgentCompute(projectId);
        this.patch(projectId, { vmRunning: true, loading: false });
      }
      const known = this.get(projectId).clis[cli];
      if (!known?.installed) {
        this.patch(projectId, { installing: cli });
        await installCli(projectId, cli);
        const after = await inspectCli(projectId, cli).catch(() => null);
        if (after) this.setCli(projectId, after);
        this.patch(projectId, { installing: null });
        if (after && cliIsSignedIn(after)) return;
      }
      const started = await startCliAuth(projectId, cli, preferredAuthMethod(this.get(projectId).clis[cli]));
      if (!current()) return;
      if (!started.sessionId || !started.authUrl) throw new Error('auth_url_missing');
      this.patch(projectId, {
        authInFlight: {
          cli,
          sessionId: started.sessionId,
          mode: started.mode,
          userCode: started.userCode,
          authUrl: started.authUrl,
        },
      });
      openPage(started.authUrl);
      if (started.mode === 'device_code') await this.waitForDeviceCode(projectId, cli, started.sessionId, current);
    } catch (error) {
      if (current()) this.patch(projectId, { lastError: message(error), authInFlight: null, installing: null, loading: false });
    }
  }

  private async waitForDeviceCode(
    projectId: string,
    cli: CliAgentId,
    sessionId: string,
    current: () => boolean,
  ) {
    const deadline = Date.now() + AUTH_TIMEOUT_MS;
    while (current() && Date.now() < deadline) {
      await sleep(AUTH_POLL_MS);
      if (!current()) return;
      const status = await pollCliAuth(projectId, cli, sessionId);
      if (authFinished(status)) {
        await this.reinspect(projectId, cli);
        if (current()) this.patch(projectId, { authInFlight: null });
        return;
      }
      if (status.status && status.status !== 'pending') {
        throw new Error(status.error || 'device_auth_failed');
      }
      const auth = this.get(projectId).authInFlight;
      if (auth && (status.userCode || status.authUrl)) {
        this.patch(projectId, {
          authInFlight: { ...auth, userCode: status.userCode ?? auth.userCode, authUrl: status.authUrl ?? auth.authUrl },
        });
      }
    }
    if (current()) throw new Error('auth_timed_out');
  }

  /**
   * Browser sign-in (Claude): the provider sends the page back to
   * `http://localhost:<port>/callback?...`, which no browser tab can serve;
   * the person pastes that address here and the VM finishes the sign-in.
   */
  async submitCallback(projectId: string, callbackUrl: string) {
    const auth = this.get(projectId).authInFlight;
    if (!auth) return;
    this.patch(projectId, { lastError: null });
    try {
      const status = await completeCliAuth(projectId, auth.cli, auth.sessionId, callbackUrl.trim());
      if (!authFinished(status)) throw new Error(status.error || 'auth_still_logged_out');
      await this.reinspect(projectId, auth.cli);
      this.patch(projectId, { authInFlight: null });
    } catch (error) {
      this.patch(projectId, { lastError: message(error) });
    }
  }

  cancelSignIn(projectId: string) {
    this.authTokens.set(projectId, (this.authTokens.get(projectId) ?? 0) + 1);
    this.patch(projectId, { authInFlight: null, lastError: null, installing: null });
  }

  async signOut(projectId: string, cli: CliAgentId) {
    this.patch(projectId, { loggingOut: cli, lastError: null });
    try {
      await logoutCli(projectId, cli);
      await this.reinspect(projectId, cli);
    } catch (error) {
      this.patch(projectId, { lastError: message(error) });
    } finally {
      this.patch(projectId, { loggingOut: null });
    }
  }

  clearError(projectId: string) {
    this.patch(projectId, { lastError: null });
  }

  /** Tests only. */
  resetForTests() {
    this.projects.clear();
    this.refreshing.clear();
    this.authTokens.clear();
  }
}

function defaultOpen(url: string) {
  if (typeof window !== 'undefined') window.open(url, '_blank', 'noopener,noreferrer');
}

export const byoStore = new ByoStore();

/** One cloud computer's BYO state; discovers on first use. */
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
