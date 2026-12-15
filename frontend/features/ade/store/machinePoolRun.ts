import { WebAgentClient } from '@/features/agent/runtime/client';
import { AgentProtocolError, runActive, runCanApprove, type AgentRun } from '@/features/agent/runtime/types';
import { adeT } from '../i18n';
import type { TranscriptSessionState } from '../types';
import { getErrorStatus, sortRuns } from './machinePoolHelpers';

export async function readSessionRuns(project: string, session: string, signal: AbortSignal) {
  const client = new WebAgentClient(project);
  const runs = sortRuns(await client.runs(session, signal));
  const latest = runs.at(-1);
  // History uses a session-wide event cursor. Only a live snapshot can supply the
  // correct run cursor, so do not subscribe from history when the snapshot fails.
  if (!signal.aborted && latest && runActive(latest)) {
    // Channel 1 uses its Host run ID as the recorded command/submission ID;
    // the Agent's turn ID is not a valid live observation cursor or target.
    const hostId = latest.request_id?.startsWith('host-run-') ? latest.request_id : latest.id;
    runs[runs.length - 1] = await client.snapshot(hostId, signal, session);
  }
  return runs;
}

// Tag the operation: an opaque provider call ID can itself be "stop".
export const decisionKey = (callId: string) => `decision:${callId}`;

function controlPending(run: AgentRun, key: string): boolean {
  if (key === 'stop') return runActive(run) && !run.stop_requested;
  return runCanApprove(run) && !!run.tools?.some(t => t.state === 'waiting' && decisionKey(t.call_id) === key);
}

/** A new text cursor isn't a new permission. Remember requests that actually
 * left the queue, not every executing tool (it may still ask for permission). */
export class LiveApprovalQueue {
  private runId = '';
  private retired = new Set<string>();

  private reconcileTools(previous: AgentRun, next: AgentRun): AgentRun {
    if (this.runId !== next.id) {
      this.retired.clear();
      this.runId = next.id;
    }
    if (previous.tools === next.tools) return next;
    const waiting = next.tools?.filter(t => t.state === 'waiting') ?? [];
    const pendingIds = new Set(waiting.map(t => t.call_id));
    for (const tool of previous.tools ?? []) {
      if (tool.state === 'approved' || tool.state === 'rejected' ||
          (tool.state === 'waiting' && !pendingIds.has(tool.call_id))) this.retired.add(tool.call_id);
    }
    if (!waiting.some(t => this.retired.has(t.call_id))) return next;
    const known = new Map(previous.tools?.map(t => [t.call_id, t]));
    const tools = next.tools?.flatMap(t => {
      if (t.state !== 'waiting' || !this.retired.has(t.call_id)) return [t];
      const old = known.get(t.call_id);
      return old ? [old] : [];
    });
    const resumed = next.state === 'waiting_approval' && !tools?.some(t => t.state === 'waiting');
    return { ...next, tools, state: resumed ? 'running' : next.state };
  }

  reconcile(previous: AgentRun | undefined, next: AgentRun): AgentRun | null {
    if (!previous || previous.id !== next.id || previous.project_id !== next.project_id ||
        previous.session_id !== next.session_id || !runActive(previous) || next.sequence < previous.sequence) return null;
    if (!runActive(next)) return next;
    if (next.sequence === previous.sequence && next.tools?.some(tool => tool.state === 'waiting' &&
        previous.tools?.some(t => t.call_id === tool.call_id && t.state !== 'waiting'))) return null;
    const run = this.reconcileTools(previous, next);
    return previous.stop_requested && !run.stop_requested ? { ...run, stop_requested: true } : run;
  }
}

export function controlFeedback(current: TranscriptSessionState, run: AgentRun) {
  const issue = current.controlError;
  const confirmed = issue && issue.runId === run.id && !controlPending(run, issue.key);
  return {
    resolving: current.resolving && controlPending(run, current.resolving) ? current.resolving : null,
    ...(confirmed && current.error === issue.message ? { error: null, controlError: null } : {}),
  };
}

export async function sendRunControl(
  target: AgentRun,
  resolving: string,
  send: (client: WebAgentClient) => Promise<AgentRun>,
  pending: () => boolean,
  accept: (run: AgentRun) => void,
) {
  const client = new WebAgentClient(target.project_id);
  let failure: unknown;
  try {
    const run = await send(client);
    if (!pending()) return;
    if (run.session_id !== target.session_id) throw new AgentProtocolError('Cloud Agent returned a different session.');
    accept(run);
  } catch (error) {
    if (error instanceof AgentProtocolError || [401, 403, 404].includes(getErrorStatus(error) ?? 0)) throw error;
    failure = error;
  }
  // A receipt or SSE event proving the decision is sufficient. Do not keep the
  // next card locked on a redundant GET, or report its failure as a failed POST.
  if (!pending()) return;
  const snapshot = await client.snapshot(target.id, undefined, target.session_id);
  if (pending()) accept(snapshot);
  if (pending()) throw failure ?? new Error(adeT(resolving === 'stop' ? 'run.stopUnconfirmed' : 'run.decisionUnconfirmed'));
}
