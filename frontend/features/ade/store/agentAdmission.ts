import { WebAgentClient } from '@/features/agent/runtime/client';
import { AgentProtocolError } from '@/features/agent/runtime/types';
import { AgentComputeGate, startFailure } from '../byo/byoTurn';
import { getAgentComputeStatus, parseCliAgentId, vmIsRunning } from '../byo/api';
import { adeT } from '../i18n';
import type { ComputeState } from '../types';
import { isMissingReceipt } from '@/features/agent/runtime/errors';
import { isWorkbenchStaleError, turnPayload, type SubmissionAttempt } from './machinePoolHelpers';

/** Admission is distinct from execution. Only an explicit pre-admission stale refusal can retry here. */
export class AgentAdmission {
  readonly gate = new AgentComputeGate();
  constructor(private readonly record: (project: string, compute: ComputeState) => void) {}

  /** A workspace may be live while this member's computer is off. A passive read cannot start it. */
  async peek(project: string, signal: AbortSignal): Promise<ComputeState> {
    try {
      const vm = await getAgentComputeStatus(project, signal);
      if (vm?.project_id && vm.project_id !== project) throw new AgentProtocolError('Cloud computer identity changed.');
      if (vm && vmIsRunning(vm)) return { status: 'live', workbenchId: vm.id, generation: vm.generation ?? '' };
      return { status: 'cold' };
    } catch (error) {
      const { code, message, retryable } = startFailure(error);
      return { status: 'failed', code, message, retryable };
    }
  }

  async open(project: string) {
    this.record(project, { status: 'connecting', generation: 1, detail: adeT('tr.waking') });
    try {
      const vm = await this.gate.open(project);
      this.record(project, { status: 'live', workbenchId: vm.id, generation: vm.generation ?? '' });
      return vm.id;
    } catch (error) {
      const failure = startFailure(error);
      const { code, message, retryable } = failure;
      this.record(project, { status: 'failed', code, message, retryable });
      throw failure;
    }
  }

  async submit(params: SubmissionAttempt, prompt: string, beforePost: () => void) {
    const { state, projectId } = params;
    const client = new WebAgentClient(projectId, state.providerKind === 'byo' ? '' : params.agentId ?? '');
    const send = async () => {
      const id = await this.open(projectId);
      beforePost();
      const input = turnPayload(params, prompt, id);
      const run = await client.submit(input);
      if (run.provider_id && !providerMatches(input.provider_id, run.provider_id)) {
        throw new AgentProtocolError(adeT('run.binding'));
      }
      return run;
    };
    try { return await send(); }
    catch (error) {
      if (!isWorkbenchStaleError(error)) throw error;
      return send();
    }
  }
}

export function providerMatches(expected: string, received: string) {
  const canonical = (id: string) => parseCliAgentId(id) ?? (id === 'cloud-pi' ? 'puppyone-agent' : id);
  return canonical(expected) === canonical(received);
}

export async function recoverReceipt(attempt: Pick<SubmissionAttempt, 'projectId' | 'remoteSessionId' | 'requestId'>,
  provider?: string | null) {
  try {
    const run = await new WebAgentClient(attempt.projectId).receipt(attempt.requestId);
    if (attempt.remoteSessionId && run.session_id !== attempt.remoteSessionId) {
      throw new AgentProtocolError('Cloud Agent returned a different session.');
    }
    if (provider && run.provider_id && !providerMatches(provider, run.provider_id)) throw new AgentProtocolError(adeT('run.binding'));
    return run;
  } catch (error) {
    if (isMissingReceipt(error)) return null;
    throw error;
  }
}
