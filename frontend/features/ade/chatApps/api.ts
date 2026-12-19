/**
 * A Cloud Machine's Agent in Telegram, Slack and WeCom chats — the web twin
 * of the desktop's `workspace/cloud/chat_apps.rs`.
 * Contract: `/api/v1/projects/{project}/chat-apps` (09-chat-apps.md).
 * Reading needs AGENT_READ, everything else AGENT_MANAGE. No route returns a
 * customer secret, and none is kept here after it is sent.
 */
import { apiRawRequest } from '@/lib/apiClient';

export type ChatPlatform = 'telegram' | 'slack' | 'wecom';
export const CHAT_PLATFORMS: readonly ChatPlatform[] = ['telegram', 'slack', 'wecom'];

/** A rule this build does not know reads as the strictest one. */
export type WhoCanAsk = 'owner' | 'members' | 'anyone';

export interface ChatConversation {
  id: string;
  platform: ChatPlatform;
  connection_id?: string | null;
  chat_kind: string;
  display_name: string;
  knock_hint?: string | null;
  /** `asking` until a manager allows it, then `active`. */
  state: string;
  enabled: boolean;
  who_can_ask: WhoCanAsk;
  workspace_name?: string | null;
}

export interface ChatConnection {
  id: string;
  platform: ChatPlatform;
  display_name: string;
  /** `pending`, `active`, `failed`, `displaced` or `revoked`. */
  status: string;
  linked_me?: boolean;
  granted_scopes?: string[];
}

export interface ChatsOverview {
  can_manage: boolean;
  conversations: ChatConversation[];
  connections: ChatConnection[];
  /** Apps this deployment has switched on; none means the feature is off. */
  platforms: ChatPlatform[];
  mentions: Partial<Record<ChatPlatform, string>>;
}

export interface SlackChannel {
  id: string;
  name: string;
  private?: boolean;
  member?: boolean;
  members?: number | null;
  bound?: { here?: boolean; state?: string | null; conversation_id?: string | null } | null;
}

export interface SlackChannels {
  connection_id: string;
  workspace_name: string;
  channels: SlackChannel[];
  /** False when a very large workspace was cut short. */
  complete: boolean;
  /** Scopes this workspace still has to grant (it reconnects for them). */
  missing_scopes: string[];
}

export interface ChatLink {
  id: string;
  purpose: string;
  platform: ChatPlatform;
  connection_id?: string | null;
  expires_at: string;
  /** `waiting`, `knocked`, `done` (Slack installed) or `expired`. */
  state: string;
  conversation?: ChatConversation | null;
  connection?: ChatConnection | null;
}

export interface ChatStarted {
  link: ChatLink;
  /** Telegram: links that carry the code. */
  links?: { group: string; dm: string } | null;
  /** WeCom: the six digits to send in the group. */
  code?: string | null;
  /** Slack (older Cloud): the line to send in the channel. */
  invite?: string | null;
  /** Slack: the browser page that installs the app. */
  install_url?: string | null;
}

/** What the backend's refusal says (`detail.code`), with the HTTP status. */
export interface ChatAppError {
  status: number;
  code: string | null;
}

export function chatAppError(error: unknown): ChatAppError {
  const e = (error ?? {}) as { status?: unknown; detail?: unknown; code?: unknown };
  const detail = e.detail as { code?: unknown } | undefined;
  let code: string | null = null;
  if (typeof detail?.code === 'string') code = detail.code;
  else if (typeof e.code === 'string') code = e.code;
  return { status: typeof e.status === 'number' ? e.status : 0, code };
}

/** Links only go to the app's own pages, or to a loopback development stand-in. */
export function trustedChatLink(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (u.protocol === 'https:') return u.hostname === 't.me' || u.hostname === 'slack.com' || u.hostname.endsWith('.slack.com');
    if (u.protocol === 'http:') return u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    return false;
  } catch {
    return false;
  }
}

/** The language it speaks in a chat: Chinese, or English for every other. */
export function chatLocale(code: string): 'zh' | 'en' {
  return code.startsWith('zh') ? 'zh' : 'en';
}

function unwrap(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const env = raw as { code?: unknown; data?: unknown };
    if (env.code === 0 && 'data' in env) return env.data;
  }
  return raw;
}

const isPlatform = (value: unknown): value is ChatPlatform => CHAT_PLATFORMS.includes(value as ChatPlatform);

/** A newer Cloud may list kinds this build does not know: those are left out. */
function known<T extends { platform?: unknown }>(list: unknown): T[] {
  return Array.isArray(list) ? (list as T[]).filter(item => item && isPlatform(item.platform)) : [];
}

function whoCanAsk(value: unknown): WhoCanAsk {
  return value === 'anyone' || value === 'members' ? value : 'owner';
}

function conversation(raw: ChatConversation): ChatConversation {
  return { ...raw, who_can_ask: whoCanAsk(raw.who_can_ask) };
}

export function parseChatsOverview(raw: unknown): ChatsOverview {
  const data = (unwrap(raw) ?? {}) as Record<string, unknown>;
  const mentions: ChatsOverview['mentions'] = {};
  for (const [platform, mention] of Object.entries((data.mentions ?? {}) as Record<string, unknown>)) {
    if (isPlatform(platform) && typeof mention === 'string') mentions[platform] = mention;
  }
  return {
    can_manage: data.can_manage === true,
    conversations: known<ChatConversation>(data.conversations).map(conversation),
    connections: known<ChatConnection>(data.connections),
    platforms: Array.isArray(data.platforms) ? data.platforms.filter(isPlatform) : [],
    mentions,
  };
}

const base = (projectId: string) => `/api/v1/projects/${encodeURIComponent(projectId)}/chat-apps`;
const seg = (value: string) => encodeURIComponent(value);

async function call<T>(endpoint: string, init?: { method: string; body?: unknown }): Promise<T> {
  const options = init
    ? { method: init.method, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) }
    : undefined;
  return unwrap(await apiRawRequest<unknown>(endpoint, options)) as T;
}

export interface SlackOrigin {
  channel: string;
  askers: Map<string, string>;
}

type ChatSource = { platform: ChatPlatform; session_id: string; chat_name: string };
type QuestionSource = ChatSource & { run_id: string; asker_label?: string | null };

/** Only enrich owner-visible Host records. Never create a card from this project-wide index. */
export function slackOrigins(data: { sessions: ChatSource[]; runs: QuestionSource[] }) {
  const origins = new Map<string, SlackOrigin>();
  for (const row of known<ChatSource>(data.sessions)) {
    if (row.platform !== 'slack' || !row.session_id) continue;
    origins.set(row.session_id, { channel: row.chat_name || 'Slack', askers: new Map() });
  }
  for (const row of known<QuestionSource>(data.runs)) {
    if (row.platform === 'slack' && row.run_id) {
      origins.get(row.session_id)?.askers.set(row.run_id, row.asker_label?.trim() || 'Slack');
    }
  }
  return origins;
}

export function slackMessage(text: string): string {
  return text.replace(/^\[Slack · [^\n]*?\](?:\r?\n| )/, '') || text;
}

export const chatAppsApi = {
  async origins(projectId: string, sessionId?: string) {
    const sessions = `${base(projectId)}/sessions`;
    return slackOrigins(await call(sessionId ? `${sessions}?session_id=${seg(sessionId)}` : sessions));
  },
  remove(projectId: string, conversationId: string): Promise<void> {
    return call(`${base(projectId)}/conversations/${seg(conversationId)}`, { method: 'DELETE' });
  },
  async chats(projectId: string): Promise<ChatsOverview> {
    return parseChatsOverview(await apiRawRequest<unknown>(base(projectId)));
  },
  /** Telegram and WeCom wait for a knock; Slack installs once per workspace. */
  start(projectId: string, platform: ChatPlatform, connectionId?: string | null): Promise<ChatStarted> {
    return call(`${base(projectId)}/links`, {
      method: 'POST',
      body: connectionId ? { platform, connection_id: connectionId } : { platform },
    });
  },
  link(projectId: string, linkId: string): Promise<ChatLink> {
    return call(`${base(projectId)}/links/${seg(linkId)}`);
  },
  /** WeCom: the bot's ID and secret, sent once and never read back. */
  connect(projectId: string, botId: string, secret: string): Promise<ChatConnection> {
    return call(`${base(projectId)}/connections`, {
      method: 'POST',
      body: { platform: 'wecom', bot_id: botId.trim(), secret: secret.trim() },
    });
  },
  async channels(projectId: string, connectionId: string): Promise<SlackChannels> {
    const raw = await call<Partial<SlackChannels>>(`${base(projectId)}/connections/${seg(connectionId)}/channels`);
    return {
      connection_id: raw.connection_id ?? connectionId,
      workspace_name: raw.workspace_name ?? '',
      channels: Array.isArray(raw.channels) ? raw.channels : [],
      complete: raw.complete !== false,
      missing_scopes: Array.isArray(raw.missing_scopes) ? raw.missing_scopes : [],
    };
  },
  /** Slack: the Agent joins `channelId` and is in it at once (no knock). */
  async bind(
    projectId: string,
    connectionId: string,
    channelId: string,
    who: 'members',
    locale: string,
  ): Promise<ChatConversation> {
    return conversation(
      await call<ChatConversation>(`${base(projectId)}/conversations`, {
        method: 'POST',
        body: {
          platform: 'slack',
          connection_id: connectionId,
          channel_id: channelId,
          who_can_ask: who,
          locale: chatLocale(locale),
        },
      }),
    );
  },
  async decide(projectId: string, chatId: string, allow: boolean): Promise<ChatConversation> {
    return conversation(
      await call<ChatConversation>(`${base(projectId)}/conversations/${seg(chatId)}/decision`, {
        method: 'POST',
        body: { decision: allow ? 'allow' : 'deny' },
      }),
    );
  },
};

export type ChatAppsApi = typeof chatAppsApi;
