/**
 * Where one cloud CLI stands on one cloud computer, as the person sees it —
 * a straight port of the desktop's `agent_compute/readiness.rs`. Waking,
 * installing and probing are our work and collapse into `preparing`;
 * signing in is the only step the person takes.
 */
import { cliIsSignedIn, type CliAgentId, type DiscoveredCli } from './api';

export type CliReadiness =
  | { kind: 'ready' }
  | { kind: 'no_models' }
  | { kind: 'preparing' }
  | { kind: 'needs_sign_in'; expired: boolean }
  | { kind: 'signing_in'; code: string | null; url: string | null; mode: string }
  | { kind: 'needs_setup' }
  | { kind: 'signing_out' }
  | { kind: 'failed'; message: string }
  | { kind: 'not_offered' };

export interface AuthInFlight {
  cli: CliAgentId;
  sessionId: string;
  mode: string;
  userCode: string | null;
  authUrl: string | null;
}

export interface ByoProjectState {
  /** Discovery finished at least once. */
  discovered: boolean;
  /** Waking, discovering or inspecting right now. */
  loading: boolean;
  clis: Partial<Record<CliAgentId, DiscoveredCli>>;
  installing: CliAgentId | null;
  authInFlight: AuthInFlight | null;
  loggingOut: CliAgentId | null;
  lastError: string | null;
  catalog: CliAgentId[];
  hostedModels?: DiscoveredCli['models'];
}

export const EMPTY_BYO_PROJECT: ByoProjectState = {
  discovered: false,
  loading: false,
  clis: {},
  installing: null,
  authInFlight: null,
  loggingOut: null,
  lastError: null,
  catalog: [],
};

function signedInReadiness(project: ByoProjectState, discovered: DiscoveredCli): CliReadiness {
  if (discovered.models.length > 0) return { kind: 'ready' };
  return project.loading ? { kind: 'preparing' } : { kind: 'no_models' };
}

export function cliReadiness(project: ByoProjectState, cli: CliAgentId): CliReadiness {
  const discovered = project.clis[cli];
  if (project.loggingOut === cli) return { kind: 'signing_out' };
  if (discovered && cliIsSignedIn(discovered)) return signedInReadiness(project, discovered);
  const auth = project.authInFlight;
  if (auth && auth.cli === cli) {
    return { kind: 'signing_in', code: auth.userCode?.trim() || null, url: auth.authUrl?.trim() || null, mode: auth.mode };
  }
  if (project.installing === cli || project.loading) return { kind: 'preparing' };
  const message = project.lastError?.trim();
  if (message) return { kind: 'failed', message };
  if (!discovered) {
    if (!project.discovered) return { kind: 'preparing' };
    return project.catalog.includes(cli) ? { kind: 'needs_setup' } : { kind: 'not_offered' };
  }
  if (!discovered.installed) return discovered.installable ? { kind: 'needs_setup' } : { kind: 'not_offered' };
  if (discovered.authState === 'unknown') return { kind: 'needs_setup' };
  return { kind: 'needs_sign_in', expired: discovered.authState === 'expired' };
}

/** The session menu offers the sign-in card instead of models. */
export function offersSignIn(readiness: CliReadiness): boolean {
  return readiness.kind === 'needs_setup' || readiness.kind === 'needs_sign_in' || readiness.kind === 'signing_in' || readiness.kind === 'failed';
}

/** A device code when the CLI offers one (Codex, Copilot), else the browser round trip (Claude). */
export function preferredAuthMethod(cli: DiscoveredCli | undefined): 'device_code' | 'loopback' {
  return cli?.authMethods.includes('device_code') ? 'device_code' : 'loopback';
}
