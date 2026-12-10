/** Public durable-run protocol; credentials and sandbox ownership stay server-side. */
export type RunState = 'queued' | 'running' | 'waiting_approval' | 'publishing'
  | 'succeeded' | 'stopped' | 'failed' | 'conflict' | 'outcome_unknown';

export type SessionVisibility = 'private' | 'project';

export type ImageAttachmentMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

export type CloudImageAttachment = {
  kind: 'image';
  name: string;
  mime_type: ImageAttachmentMime;
  data_base64: string;
};

export type AgentToolContentPart = {
  type: string;
  text?: string;
  mimeType?: string;
  mime_type?: string;
  data?: string;
};

export type AgentTool = {
  call_id: string; name: string; input: Record<string, unknown>;
  state: 'waiting' | 'approved' | 'rejected' | 'executing' | 'completed';
  result?: { content?: AgentToolContentPart[]; isError?: boolean;
    details?: { code?: string; recoverable?: boolean; [key: string]: unknown } } | null;
};

export type AgentRun = {
  id: string; project_id: string; agent_id: string; provider_id?: string; session_id: string; request_id: string;
  workbench_id?: string | null;
  user_id?: string | null;
  sender_name?: string | null;
  sender_avatar_url?: string | null;
  session_visibility?: SessionVisibility | null;
  session_owner_user_id?: string | null;
  session_owner_name?: string | null;
  prompt: string; state: RunState; sequence: number; stop_requested: boolean;
  snapshot: { text?: string; reasoning?: string; thinking?: string; code?: string; resource_retained?: boolean };
  attachments?: CloudImageAttachment[];
  publication: { status?: string; [key: string]: unknown } | null;
  tools?: AgentTool[]; created_at: string; updated_at: string;
};

export type AgentSession = {
  id: string; agent_id: string; provider_id?: string; title: string | null; mode: string;
  visibility?: SessionVisibility | null;
  owner_user_id?: string | null;
  owner_name?: string | null;
  created_at: string; updated_at: string;
};

export type Submission = {
  request_id: string;
  prompt: string;
  session_id?: string;
  provider_id?: string;
  agent_id?: string;
  workbench_id?: string | null;
  session_visibility?: SessionVisibility;
  attachments?: CloudImageAttachment[];
  model?: string;
  reasoning_effort?: string;
};

export type AgentEvent = { id: number; event: string; data: unknown };

export const runActive = (run?: AgentRun) => Boolean(run &&
  ['queued', 'running', 'waiting_approval', 'publishing'].includes(run.state));

export const runStopping = (run: AgentRun | undefined, resolving: string | null) =>
  Boolean(run?.stop_requested || resolving === 'stop');

export const isRunShared = (run?: AgentRun | null) => run?.session_visibility === 'project';

export const isSessionShared = (session?: AgentSession | null) => session?.visibility === 'project';

export class AgentProtocolError extends Error {
  constructor(message: string) { super(message); this.name = 'AgentProtocolError'; }
}
