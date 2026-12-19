/**
 * "Add to chat" for one Cloud Machine — the web twin of the desktop's
 * `features/cloud/chat_apps.rs` (`AddFlow` + `CloudChats`).
 *
 * Slack installs once per workspace in the browser, then a channel is picked
 * here and the Agent is in it at once. Telegram and WeCom hand out a link or
 * a code and wait (ten minutes) for the chat to knock; the manager lets it in.
 * While a wait is on, the server is asked every three seconds.
 */
import {
  chatAppError,
  chatAppsApi,
  trustedChatLink,
  type ChatAppsApi,
  type ChatConnection,
  type ChatConversation,
  type ChatLink,
  type ChatPlatform,
  type ChatStarted,
  type ChatsOverview,
  type SlackChannel,
  type SlackChannels,
} from './api';
import { rememberPlatforms } from './platformsCache';

export const WAITING_REFRESH_MS = 3_000;
export const WAIT_MS = 10 * 60_000;

export type FlowError =
  | 'failed'
  | 'notManager'
  | 'slackNotAdded'
  | 'channelPrivate'
  | 'channelTaken'
  | 'channelArchived'
  | 'slackReconnect'
  | 'slackBusy'
  | 'wecomRejected'
  | 'wecomElsewhere'
  | 'wecomTaken';

export type FlowStage =
  | { kind: 'add' }
  /** Slack: installing in the browser. */
  | { kind: 'installing' }
  /** The link or code is out; waiting for the chat. */
  | { kind: 'waiting' }
  /** WeCom: the bot connects in the gateway. */
  | { kind: 'connecting' }
  /** Slack: picking a channel. */
  | { kind: 'pick' }
  | { kind: 'knocked'; chat: ChatConversation }
  | { kind: 'in'; chat: ChatConversation }
  /** Ten minutes passed without a chat. */
  | { kind: 'lapsed' };

export interface ChatAddState {
  /** The project's chats were read at least once. */
  known: boolean;
  canManage: boolean;
  platforms: ChatPlatform[];
  connections: ChatConnection[];
  mentions: ChatsOverview['mentions'];
  platform: ChatPlatform;
  stage: FlowStage;
  started: ChatStarted | null;
  /** The WeCom bot or Slack workspace this wait belongs to. */
  connection: ChatConnection | null;
  busy: boolean;
  error: FlowError | null;
  channels: SlackChannels | null;
  channel: string | null;
  /** Slack: this Cloud has no channel list; the invite line and the knock. */
  legacy: boolean;
  deadline: number;
  /** The chat a manager just turned away. */
  turnedAway: string | null;
  deciding: boolean;
}

/** Where a channel stands for this project. */
export type Seat = { kind: 'free'; members: number | null } | { kind: 'here' } | { kind: 'elsewhere' };

export function seat(channel: SlackChannel): Seat {
  const bound = channel.bound;
  // A channel still knocking here is let in by picking it.
  if (bound?.here && bound.state !== 'asking') return { kind: 'here' };
  if (bound && !bound.here) return { kind: 'elsewhere' };
  return { kind: 'free', members: typeof channel.members === 'number' ? channel.members : null };
}

/** The channels the search leaves: by name, with or without the `#`. */
export function matchingChannels(channels: readonly SlackChannel[], query: string): SlackChannel[] {
  const needle = query.trim().replace(/^#+/, '').toLowerCase();
  return channels.filter(c => !needle || c.name.toLowerCase().includes(needle));
}

/** What a refusal to read or pick a channel says. */
export function pickError(error: unknown): FlowError {
  const { status, code } = chatAppError(error);
  switch (code) {
    case 'chat_app_channel_private':
      return 'channelPrivate';
    case 'chat_app_channel_taken':
      return 'channelTaken';
    case 'chat_app_channel_archived':
    case 'chat_app_channel_not_found':
      return 'channelArchived';
    case 'chat_app_reconnect_needed':
      return 'slackReconnect';
    case 'chat_app_rate_limited':
      return 'slackBusy';
    default:
      if (status === 429) return 'slackBusy';
      return status === 403 ? 'notManager' : 'failed';
  }
}

/** What a refusal to connect a WeCom bot says. */
function connectError(error: unknown): FlowError {
  const { status } = chatAppError(error);
  if (status === 403) return 'notManager';
  return status === 409 ? 'wecomTaken' : 'failed';
}

export function isWaiting(stage: FlowStage): boolean {
  return stage.kind === 'installing' || stage.kind === 'connecting' || stage.kind === 'waiting';
}

export interface ChatAddDeps {
  api?: ChatAppsApi;
  now?: () => number;
}

/** Opens a page the person asked for (pre-opened on their click, so not blocked). */
export type OpenPage = (url: string) => void;

function freshFlow(platform: ChatPlatform): Pick<
  ChatAddState,
  | 'platform'
  | 'stage'
  | 'started'
  | 'connection'
  | 'busy'
  | 'error'
  | 'channels'
  | 'channel'
  | 'legacy'
  | 'deadline'
  | 'turnedAway'
  | 'deciding'
> {
  return {
    platform,
    stage: { kind: 'add' },
    started: null,
    connection: null,
    busy: false,
    error: null,
    channels: null,
    channel: null,
    legacy: false,
    deadline: 0,
    turnedAway: null,
    deciding: false,
  };
}

export class ChatAddFlow {
  private state: ChatAddState;
  private readonly listeners = new Set<() => void>();
  private readonly api: ChatAppsApi;
  private readonly now: () => number;
  private poll: ReturnType<typeof setInterval> | null = null;
  private latest = 0;
  private disposed = false;
  /** The app the menu asked for; the first one offered otherwise. */
  private readonly requested: ChatPlatform | null;

  constructor(
    readonly projectId: string,
    platform: ChatPlatform | null,
    deps: ChatAddDeps = {},
  ) {
    this.api = deps.api ?? chatAppsApi;
    this.now = deps.now ?? Date.now;
    this.state = {
      known: false,
      canManage: false,
      platforms: [],
      connections: [],
      mentions: {},
      ...freshFlow(platform ?? 'slack'),
    };
    this.requested = platform;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.state;

  private set(patch: Partial<ChatAddState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
    this.schedule();
  }

  dispose() {
    this.disposed = true;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    this.listeners.clear();
  }

  mention(platform: ChatPlatform): string {
    return this.state.mentions[platform] ?? '@PuppyOne';
  }

  /** The Slack workspace channels are picked from: the one this person installed, else any. */
  slackWorkspace(): ChatConnection | null {
    const active = this.slackWorkspaces();
    return active.find(c => c.linked_me) ?? active[0] ?? null;
  }

  slackWorkspaces(): ChatConnection[] {
    return this.state.connections.filter(c => c.platform === 'slack' && c.status === 'active');
  }

  wecomBot(): ChatConnection | null {
    return this.state.connections.find(c => c.platform === 'wecom' && c.status === 'active') ?? null;
  }

  // --- reading -------------------------------------------------------------

  private schedule() {
    const want = !this.disposed && isWaiting(this.state.stage);
    if (want && !this.poll) this.poll = setInterval(() => void this.refresh(), WAITING_REFRESH_MS);
    if (!want && this.poll) {
      clearInterval(this.poll);
      this.poll = null;
    }
  }

  async load() {
    await this.refresh();
  }

  async refresh() {
    const request = ++this.latest;
    const { stage, started } = this.state;
    const linkId = isWaiting(stage) ? (started?.link.id ?? null) : null;
    let overview: ChatsOverview | null = null;
    let refused = false;
    try {
      overview = await this.api.chats(this.projectId);
    } catch (error) {
      const { status } = chatAppError(error);
      refused = status === 403 || status === 404;
    }
    const link = linkId ? await this.api.link(this.projectId, linkId).catch(() => null) : null;
    if (request !== this.latest || this.disposed) return;
    if (overview) this.receive(overview);
    else if (refused) this.set({ known: true, canManage: false, platforms: [], connections: [] });
    this.expire();
    if (link) await this.follow(link);
    await this.followConnection();
    await this.slackStartWhenReady();
  }

  private receive(overview: ChatsOverview) {
    rememberPlatforms(this.projectId, overview.platforms);
    const first = !this.state.known;
    // Settings owns Slack; the computer menu may only switch among other apps.
    const platforms = overview.platforms.filter(p => (p === 'slack') === (this.requested === 'slack'));
    const patch: Partial<ChatAddState> = {
      known: true,
      canManage: overview.can_manage,
      platforms,
      connections: overview.connections,
      mentions: overview.mentions,
    };
    // The app asked for, or the first this Cloud offers.
    if (first && platforms.length > 0) {
      const platform = this.requested && platforms.includes(this.requested) ? this.requested : platforms[0];
      if (platform !== this.state.platform) Object.assign(patch, freshFlow(platform));
    }
    this.set(patch);
  }

  private expire() {
    const { stage, deadline } = this.state;
    if (isWaiting(stage) && deadline > 0 && this.now() >= deadline) {
      this.set({ stage: { kind: 'lapsed' } });
    }
  }

  /** The wait moves on with what the server says about its link. */
  private async follow(link: ChatLink) {
    const { stage } = this.state;
    if (link.state === 'knocked' && stage.kind === 'waiting' && link.conversation) {
      this.set({ stage: { kind: 'knocked', chat: link.conversation } });
    } else if (link.state === 'done' && stage.kind === 'installing') {
      // Slack is in this workspace now: pick a channel from it.
      const connection = link.connection ?? null;
      const connections = connection
        ? [...this.state.connections.filter(c => c.id !== connection.id), connection]
        : this.state.connections;
      this.set({ connections, connection, started: null });
      await this.pick();
    } else if (link.state === 'expired' && (stage.kind === 'waiting' || stage.kind === 'installing')) {
      this.set({
        stage: { kind: 'lapsed' },
        error: stage.kind === 'installing' ? 'slackNotAdded' : this.state.error,
      });
    }
  }

  /** WeCom: the bot connects in the gateway; the wait for a group starts once it has. */
  private async followConnection() {
    const { platform, stage, connection } = this.state;
    const waitingOnBot = platform === 'wecom' && stage.kind === 'waiting';
    if ((stage.kind !== 'connecting' && !waitingOnBot) || !connection) return;
    const now = this.state.connections.find(c => c.id === connection.id);
    if (!now) return;
    if (now.status === 'active' && !waitingOnBot) {
      this.set({ connection: now });
      await this.begin(now.id);
    } else if (now.status === 'failed') {
      this.set({ stage: { kind: 'add' }, error: 'wecomRejected' });
    } else if (now.status === 'displaced') {
      this.set({ stage: { kind: 'add' }, error: 'wecomElsewhere' });
    }
  }

  /** Slack already in a workspace: its channels are the first thing to see. */
  private async slackStartWhenReady() {
    const s = this.state;
    const fresh = s.platform === 'slack' && s.stage.kind === 'add' && !s.started && !s.error && !s.busy;
    if (fresh && s.canManage && this.slackWorkspace()) await this.slackAdd();
  }

  // --- adding --------------------------------------------------------------

  /** The app chosen at the top; a wait in another app ends. */
  async choose(platform: ChatPlatform) {
    if (this.state.platform === platform) return;
    this.set(freshFlow(platform));
    await this.slackStartWhenReady();
  }

  /** Starts (or restarts) the wait: a new link or code, ten minutes. */
  private async begin(connectionId: string | null, open?: OpenPage) {
    const platform = this.state.platform;
    this.set({ busy: true, error: null });
    let started: ChatStarted;
    try {
      started = await this.api.start(this.projectId, platform, connectionId);
    } catch (error) {
      if (this.state.platform !== platform) return;
      const { status } = chatAppError(error);
      if (status === 403) this.set({ busy: false, error: 'notManager' });
      else if (status === 409 && platform === 'wecom') this.set({ busy: false, stage: { kind: 'add' }, error: 'wecomElsewhere' });
      else this.set({ busy: false, error: 'failed' });
      return;
    }
    if (this.state.platform !== platform) return;
    this.set({
      busy: false,
      stage: { kind: started.install_url ? 'installing' : 'waiting' },
      deadline: this.now() + WAIT_MS,
      turnedAway: null,
      started,
    });
    if (started.install_url && trustedChatLink(started.install_url)) open?.(started.install_url);
  }

  /** Slack: install in a workspace, or pick a channel in the one already in. */
  async slackAdd(open?: OpenPage) {
    const ready = this.slackWorkspace();
    if (ready && !this.state.legacy) {
      this.set({ connection: ready });
      await this.pick();
    } else if (ready) {
      this.set({ connection: ready });
      await this.begin(ready.id);
    } else {
      await this.begin(null, open);
    }
  }

  /** Slack: install in another workspace (or the same one again, for the scopes it lacks). */
  async slackInstall(open?: OpenPage) {
    if (this.state.platform !== 'slack') return;
    this.set({ stage: { kind: 'add' }, channels: null, channel: null });
    await this.begin(null, open);
  }

  /** Slack: the channels of another workspace this space has. */
  async slackSwitch(connectionId: string) {
    const found = this.slackWorkspaces().find(c => c.id === connectionId);
    if (!found) return;
    this.set({ connection: found, channel: null });
    await this.pick();
  }

  /** Slack: reads the workspace's channels (again, after an `/invite`). */
  async pick() {
    const connectionId = this.state.connection?.id;
    if (!connectionId) return;
    this.set({ stage: { kind: 'pick' }, busy: true, error: null });
    try {
      const listed = await this.api.channels(this.projectId, connectionId);
      if (!this.stillPicking(connectionId)) return;
      const keep = this.state.channel && listed.channels.some(c => c.id === this.state.channel);
      this.set({ busy: false, channels: listed, channel: keep ? this.state.channel : null });
    } catch (error) {
      if (!this.stillPicking(connectionId)) return;
      const { status } = chatAppError(error);
      if (status === 404 || status === 405) {
        // A Cloud from before the channel list: the invite line instead.
        this.set({ busy: false, legacy: true, stage: { kind: 'add' } });
        await this.begin(connectionId);
        return;
      }
      this.set({ busy: false, error: pickError(error) });
    }
  }

  private stillPicking(connectionId: string) {
    return this.state.stage.kind === 'pick' && this.state.connection?.id === connectionId;
  }

  selectChannel(channelId: string) {
    this.set({ channel: channelId, error: null });
  }

  /** Slack: the Agent joins the channel picked and is in it at once, speaking `locale`. */
  async bind(locale: string) {
    const { connection, channel, busy, stage } = this.state;
    if (!connection || !channel || busy || stage.kind !== 'pick') return;
    this.set({ busy: true, error: null });
    try {
      const chat = await this.api.bind(this.projectId, connection.id, channel, 'members', locale);
      if (this.state.stage.kind !== 'pick') return;
      this.set({ busy: false, stage: { kind: 'in', chat } });
    } catch (error) {
      if (this.state.stage.kind !== 'pick') return;
      const flowError = pickError(error);
      this.set({ busy: false, error: flowError, channels: this.markTaken(flowError, channel) });
    }
  }

  /** Taken meanwhile: the list says so from now on. */
  private markTaken(error: FlowError, channelId: string): SlackChannels | null {
    const list = this.state.channels;
    if (error !== 'channelTaken' || !list) return list;
    return {
      ...list,
      channels: list.channels.map(c =>
        c.id === channelId ? { ...c, bound: { here: false, state: 'active', conversation_id: null } } : c,
      ),
    };
  }

  /** Telegram: "Add to a group" / "Chat with it yourself" open Telegram on a link that carries the code. */
  async telegramOpen(group: boolean, open: OpenPage) {
    const links = this.state.started?.links;
    if (links && this.state.stage.kind === 'waiting') {
      const url = group ? links.group : links.dm;
      if (trustedChatLink(url)) open(url);
      return;
    }
    await this.begin(null);
    const fresh = this.state.started?.links;
    if (!fresh || this.state.stage.kind !== 'waiting') return;
    const url = group ? fresh.group : fresh.dm;
    if (trustedChatLink(url)) open(url);
  }

  /** WeCom: the bot's ID and secret, then the six-digit code once it connects. */
  async wecomConnect(botId: string, secret: string) {
    if (!botId.trim() || !secret.trim() || this.state.busy) return;
    this.set({ busy: true, error: null });
    try {
      const connection = await this.api.connect(this.projectId, botId, secret);
      if (this.state.platform !== 'wecom') return;
      this.set({ busy: false, stage: { kind: 'connecting' }, deadline: this.now() + WAIT_MS, connection });
    } catch (error) {
      if (this.state.platform !== 'wecom') return;
      this.set({ busy: false, error: connectError(error) });
    }
  }

  /** WeCom with a bot already connected: straight to the code. */
  async wecomUseBot() {
    const bot = this.wecomBot();
    if (!bot) return;
    this.set({ connection: bot });
    await this.begin(bot.id);
  }

  /** "Get a new link" / "Try again": the same first step again. */
  async renew() {
    const connectionId = this.state.connection?.id ?? null;
    if (this.state.platform === 'slack' && !connectionId) {
      this.set({ stage: { kind: 'add' }, error: null });
      return;
    }
    await this.begin(connectionId);
  }

  /** "Add another chat": back to the start in the same app. */
  async addAnother() {
    this.set(freshFlow(this.state.platform));
    await this.slackStartWhenReady();
  }

  /** A knocking chat: let it in, or turn it away. */
  async decide(allow: boolean) {
    const stage = this.state.stage;
    if (stage.kind !== 'knocked' || this.state.deciding) return;
    this.set({ deciding: true, error: null });
    try {
      const chat = await this.api.decide(this.projectId, stage.chat.id, allow);
      if (allow) this.set({ deciding: false, stage: { kind: 'in', chat } });
      else this.set({ ...freshFlow(this.state.platform), turnedAway: stage.chat.display_name });
    } catch {
      this.set({ deciding: false, error: 'failed' });
    }
  }
}
