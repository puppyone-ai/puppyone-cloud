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

export type QuestionPrompt = {
  header: string; question: string; multiple: boolean; custom: boolean;
  options: Array<{ label: string; description: string }>;
};
export type AgentQuestion = {
  requestId: string; replyStatus?: string | null; questions: QuestionPrompt[]; sequence?: number;
};
export type QuestionResolution = { rejected: boolean; answers: Array<{ questionId: string; answers: string[] }> };
export type RunArtifact = {
  id: string; kind: string; title?: string; contentRevision?: string;
  source: { type: 'workspace_path'; relative_path: string } | { type: 'external_url'; url: string }
    | { type: 'inline_html'; html: string } | { type: 'inline_blob'; mime_type: string; data_base64: string };
};

export type AgentTool = {
  /** Byte position in UTF-8 assistant text, not a JavaScript string index. */
  text_offset?: number;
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
  snapshot: { text?: string; reasoning?: string; thinking?: string; code?: string; resource_retained?: boolean;
    reply_phase?: 'streaming' | 'completed'; error_message?: string };
  questions?: AgentQuestion[];
  artifacts?: RunArtifact[];
  attachments?: CloudImageAttachment[];
  publication: { status?: string; [key: string]: unknown } | null;
  tools?: AgentTool[]; created_at: string; updated_at: string;
};

export type AgentSession = {
  id: string; agent_id: string; provider_id?: string; title: string | null; mode: string;
  visibility?: SessionVisibility | null;
  owner_user_id?: string | null;
  owner_name?: string | null;
  archived?: boolean;
  archived_at?: string | null;
  last_state?: string | null;
  last_sequence?: number;
  workspace_root?: string | null;
  model?: string | null;
  provider_session_id?: string | null;
  created_at: string; updated_at: string;
};

export type HostChatRecordSession = {
  id: string;
  workspace_root: string;
  provider_id: string;
  provider_session_id?: string | null;
  title: string;
  title_source?: string;
  model?: string | null;
  selection?: Record<string, unknown>;
  sandboxed?: boolean;
  source_scope_id?: string | null;
  last_state?: string;
  last_sequence: number;
  created_at: string;
  updated_at: string;
  archived_at?: string | null;
  deleted_at?: string | null;
};

export type HostChatRecordEvent = {
  sequence: number;
  schema_version?: number;
  kind: string;
  turn_id?: string | null;
  item_id?: string | null;
  emitted_at: string;
  envelope?: Record<string, unknown> | null;
};

export type HostChatHistoryEventsResponse = {
  session: HostChatRecordSession;
  events: HostChatRecordEvent[];
  last_sequence: number;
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

export const runCanApprove = (run?: AgentRun) => Boolean(run && !run.stop_requested &&
  (run.state === 'waiting_approval' || run.state === 'running'));

export const pendingQuestion = (run?: AgentRun) => runCanApprove(run)
  ? run?.questions?.find(q => q.questions.length > 0 &&
      !['dispatching', 'accepted', 'outcome-unknown', 'outcome_unknown'].includes(q.replyStatus ?? '')) : undefined;

export const replyStreaming = (run: AgentRun) => run.state === 'running' && !run.stop_requested &&
  !['interrupt_outcome_unknown', 'outcome_unknown'].includes(run.snapshot.code ?? '') && run.snapshot.reply_phase !== 'completed';

export const runStopping = (run: AgentRun | undefined, resolving: string | null) =>
  runActive(run) && run?.snapshot.code !== 'interrupt_outcome_unknown'
    && Boolean(run?.stop_requested || resolving === 'stop');

export const isRunShared = (run?: AgentRun | null) => run?.session_visibility === 'project';

export const isSessionShared = (session?: AgentSession | null) => session?.visibility === 'project';

export class AgentProtocolError extends Error {
  constructor(message: string) { super(message); this.name = 'AgentProtocolError'; }
}
