import type { MessagePart } from '@/components/chat/types';
import { replyParts } from './replyParts';
import { replyStreaming, runActive, type AgentRun, type AgentTool } from './types';

export function projectRunMessages(runs: AgentRun[]) {
  return runs.flatMap(run => {
    const parts: MessagePart[] = [];
    const text = run.snapshot.text ?? '';
    for (const part of replyParts(text, text, run.tools ?? [])) {
      if ('text' in part) { parts.push({ type: 'text', content: part.text }); continue; }
      for (const tool of part.tools) parts.push({ type: 'tool', toolId: tool.call_id,
        toolName: tool.name, toolInput: JSON.stringify(tool.input), toolStatus: toolStatus(tool, runActive(run)),
        toolOutput: (tool.result?.content ?? []).filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
          || (tool.state === 'rejected' ? 'You declined this tool call. The Agent can continue with another approach.' : ''),
      });
    }
    return [
      { id: `${run.id}:user`, role: 'user' as const, content: run.prompt, timestamp: new Date(run.created_at), parts: undefined, isStreaming: false },
      { id: `${run.id}:assistant`, role: 'assistant' as const, content: run.snapshot.text ?? '',
        timestamp: new Date(run.updated_at), parts, isStreaming: replyStreaming(run) },
    ];
  });
}

export function runStatus(run?: AgentRun): string | null {
  if (!run) return null;
  if (runActive(run) && run.snapshot.code === 'interrupt_outcome_unknown')
    return 'The Agent has not confirmed the stop. This task may still be running.';
  if (runActive(run) && run.snapshot.code === 'outcome_unknown')
    return 'Waiting for confirmation from the Agent. This request will not repeat automatically.';
  switch (run.state) {
    case 'queued': return 'Waiting to start';
    case 'waiting_approval': return 'Waiting for your approval';
    case 'publishing': return 'Uploading committed changes to Cloud';
    case 'stopped': return run.snapshot.code === 'approval_expired'
      ? 'Stopped because the approval request went unanswered. Your work is kept in this workspace.'
      : 'Stopped';
    case 'conflict': return 'The Cloud has newer changes. Your work is kept in this workspace.';
    case 'outcome_unknown': return run.snapshot.code === 'publication_outcome_unknown'
      ? 'Upload confirmation is unavailable. Your work is kept, and the Agent task will not repeat automatically.'
      : 'Result confirmation is unavailable. The Agent task will not repeat automatically.';
    case 'failed': return run.snapshot.error_message || `Agent could not finish${run.snapshot.code ? ` (${run.snapshot.code})` : ''}.`;
    default: return null;
  }
}

function toolStatus(tool: AgentTool, active: boolean): MessagePart['toolStatus'] {
  if (tool.state === 'completed') return tool.result?.isError ? 'error' : 'completed';
  if (tool.state === 'rejected' || !active) return 'error';
  return 'running';
}
