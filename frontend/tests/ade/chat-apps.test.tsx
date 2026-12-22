import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chatAppError,
  parseChatsOverview,
  trustedChatLink,
  type ChatAppsApi,
  type ChatsOverview,
  type SlackChannels,
} from '@/features/ade/chatApps/api';
import { ChatAddFlow, matchingChannels, seat, WAIT_MS } from '@/features/ade/chatApps/addFlow';
import { AddToChatDialog } from '@/features/ade/chatApps/AddToChatDialog';
import { SlackIntegration } from '@/features/ade/chatApps/SlackIntegration';
import { AddToChatMenuItem } from '@/features/ade/chatApps/AddToChatMenuItem';
import { forgetPlatformsForTest, rememberPlatforms } from '@/features/ade/chatApps/platformsCache';
import { resetWorkspacePreferencesForTests, setAdeLanguage } from '@/lib/workspacePreferences';

const api = vi.hoisted(() => ({ raw: vi.fn() }));
vi.mock('@/lib/apiClient', () => ({ apiRawRequest: api.raw }));

const SLACK_WS = { id: 'w1', platform: 'slack', display_name: 'Acme', status: 'active', linked_me: true } as const;

function overview(patch: Partial<ChatsOverview> = {}): ChatsOverview {
  return {
    can_manage: true,
    conversations: [],
    connections: [],
    platforms: ['slack', 'telegram', 'wecom'],
    mentions: { slack: '@PuppyOne', telegram: '@puppy_bot' },
    ...patch,
  };
}

const CHANNELS: SlackChannels = {
  connection_id: 'w1',
  workspace_name: 'Acme',
  complete: true,
  missing_scopes: [],
  channels: [
    { id: 'C1', name: 'design', members: 8 },
    { id: 'C2', name: 'launch', bound: { here: false, state: 'active' } },
    { id: 'C3', name: 'ops', bound: { here: true, state: 'active' } },
    { id: 'C4', name: 'secret', private: true, member: true },
  ],
};

const chat = (patch: Record<string, unknown> = {}) => ({
  id: 'c1',
  platform: 'slack' as const,
  chat_kind: 'group',
  display_name: '#design',
  state: 'active',
  enabled: true,
  who_can_ask: 'members' as const,
  ...patch,
});

function fakeApi(over: Partial<ChatsOverview> = {}) {
  return {
    chats: vi.fn(async () => overview(over)),
    origins: vi.fn(),
    remove: vi.fn(),
    start: vi.fn(),
    link: vi.fn(),
    connect: vi.fn(),
    channels: vi.fn(async () => CHANNELS),
    bind: vi.fn(async () => chat()),
    decide: vi.fn(),
  } satisfies Record<keyof ChatAppsApi, unknown>;
}

const asApi = (fake: ReturnType<typeof fakeApi>) => fake as unknown as ChatAppsApi;

describe('chat apps API (desktop workspace/cloud/chat_apps.rs)', () => {
  it('reads the overview and leaves out apps this build does not know', () => {
    const parsed = parseChatsOverview({
      code: 0,
      data: {
        can_manage: true,
        platforms: ['slack', 'discord', 'telegram'],
        connections: [SLACK_WS, { id: 'x', platform: 'discord' }],
        conversations: [{ ...chat(), who_can_ask: 'someday' }],
        mentions: { slack: '@PuppyOne', discord: '@x' },
      },
    });
    expect(parsed.platforms).toEqual(['slack', 'telegram']);
    expect(parsed.connections.map(c => c.id)).toEqual(['w1']);
    expect(parsed.conversations[0].who_can_ask).toBe('owner');
    expect(parsed.mentions).toEqual({ slack: '@PuppyOne' });
  });

  it('reads refusal codes and opens only the apps’ own pages', () => {
    expect(chatAppError({ status: 409, detail: { code: 'chat_app_channel_taken' } })).toEqual({
      status: 409,
      code: 'chat_app_channel_taken',
    });
    expect(trustedChatLink('https://slack.com/oauth/v2/authorize?x=1')).toBe(true);
    expect(trustedChatLink('https://acme.slack.com/x')).toBe(true);
    expect(trustedChatLink('https://t.me/puppy_bot?startgroup=abc')).toBe(true);
    expect(trustedChatLink('https://evil.example/slack.com')).toBe(false);
    expect(trustedChatLink('javascript:alert(1)')).toBe(false);
  });

  it('binds a Slack channel with the chosen rule and the window language', async () => {
    api.raw.mockResolvedValueOnce(chat());
    const { chatAppsApi } = await import('@/features/ade/chatApps/api');
    await chatAppsApi.bind('p1', 'w1', 'C1', 'members', 'zh-CN');
    expect(api.raw).toHaveBeenCalledWith('/api/v1/projects/p1/chat-apps/conversations', {
      method: 'POST',
      body: JSON.stringify({ platform: 'slack', connection_id: 'w1', channel_id: 'C1', who_can_ask: 'members', locale: 'zh' }),
    });
  });
});

describe('Add to chat flow (desktop features/cloud/chat_apps.rs)', () => {
  beforeEach(() => forgetPlatformsForTest());

  it('seats channels and searches with or without the #', () => {
    expect(CHANNELS.channels.map(c => seat(c).kind)).toEqual(['free', 'elsewhere', 'here', 'free']);
    expect(seat({ id: 'C9', name: 'k', bound: { here: true, state: 'asking' } }).kind).toBe('free');
    expect(matchingChannels(CHANNELS.channels, '#des').map(c => c.name)).toEqual(['design']);
    expect(matchingChannels(CHANNELS.channels, '  ').length).toBe(4);
  });

  it('Slack the first time: installs in the browser, then picks a channel and is in', async () => {
    const fake = fakeApi();
    fake.start.mockResolvedValue({
      link: { id: 'l1', purpose: 'slack_install', platform: 'slack', expires_at: '', state: 'waiting' },
      install_url: 'https://slack.com/oauth/v2/authorize?state=x',
    });
    const flow = new ChatAddFlow('p1', 'slack', { api: asApi(fake) });
    await flow.load();
    expect(flow.getSnapshot().stage.kind).toBe('add');

    const open = vi.fn();
    await flow.slackAdd(open);
    expect(fake.start).toHaveBeenCalledWith('p1', 'slack', null);
    expect(open).toHaveBeenCalledWith('https://slack.com/oauth/v2/authorize?state=x');
    expect(flow.getSnapshot().stage.kind).toBe('installing');

    fake.link.mockResolvedValue({
      id: 'l1',
      purpose: 'slack_install',
      platform: 'slack',
      expires_at: '',
      state: 'done',
      connection: SLACK_WS,
    });
    await flow.refresh();
    expect(fake.link).toHaveBeenCalledWith('p1', 'l1');
    expect(fake.channels).toHaveBeenCalledWith('p1', 'w1');
    expect(flow.getSnapshot().stage.kind).toBe('pick');
    expect(flow.getSnapshot().channels?.workspace_name).toBe('Acme');

    flow.selectChannel('C1');
    await flow.bind('zh');
    expect(fake.bind).toHaveBeenCalledWith('p1', 'w1', 'C1', 'members', 'zh');
    expect(flow.getSnapshot().stage).toEqual({ kind: 'in', chat: chat() });
    flow.dispose();
  });

  it('Slack already in a workspace: opens straight on its channels', async () => {
    const fake = fakeApi({ connections: [SLACK_WS] });
    const flow = new ChatAddFlow('p1', 'slack', { api: asApi(fake) });
    await flow.load();
    expect(fake.start).not.toHaveBeenCalled();
    expect(flow.getSnapshot().stage.kind).toBe('pick');
    expect(flow.getSnapshot().connection?.id).toBe('w1');
    flow.dispose();
  });

  it('a channel taken meanwhile is marked in the list', async () => {
    const fake = fakeApi({ connections: [SLACK_WS] });
    fake.bind.mockRejectedValue({ status: 409, detail: { code: 'chat_app_channel_taken' } });
    const flow = new ChatAddFlow('p1', 'slack', { api: asApi(fake) });
    await flow.load();
    flow.selectChannel('C1');
    await flow.bind('en');
    const state = flow.getSnapshot();
    expect(state.error).toBe('channelTaken');
    expect(state.stage.kind).toBe('pick');
    expect(seat(state.channels!.channels[0]).kind).toBe('elsewhere');
    flow.dispose();
  });

  it('an older Cloud without the channel list gets the invite line', async () => {
    const fake = fakeApi({ connections: [SLACK_WS] });
    fake.channels.mockRejectedValue({ status: 404 });
    fake.start.mockResolvedValue({
      link: { id: 'l2', purpose: 'slack_wait', platform: 'slack', expires_at: '', state: 'waiting' },
      invite: '/invite @PuppyOne',
    });
    const flow = new ChatAddFlow('p1', 'slack', { api: asApi(fake) });
    await flow.load();
    expect(fake.start).toHaveBeenCalledWith('p1', 'slack', 'w1');
    expect(flow.getSnapshot()).toMatchObject({ legacy: true, stage: { kind: 'waiting' } });
    flow.dispose();
  });

  it('Telegram: opens the group link, the chat knocks, the manager lets it in', async () => {
    const fake = fakeApi();
    fake.start.mockResolvedValue({
      link: { id: 'l3', purpose: 'knock', platform: 'telegram', expires_at: '', state: 'waiting' },
      links: { group: 'https://t.me/puppy_bot?startgroup=c', dm: 'https://t.me/puppy_bot?start=c' },
    });
    const flow = new ChatAddFlow('p1', 'telegram', { api: asApi(fake) });
    await flow.load();
    const open = vi.fn();
    await flow.telegramOpen(true, open);
    expect(open).toHaveBeenCalledWith('https://t.me/puppy_bot?startgroup=c');
    expect(flow.getSnapshot().stage.kind).toBe('waiting');

    const knocking = chat({ id: 'c2', platform: 'telegram', display_name: 'Design team', state: 'asking' });
    fake.link.mockResolvedValue({ id: 'l3', purpose: 'knock', platform: 'telegram', expires_at: '', state: 'knocked', conversation: knocking });
    await flow.refresh();
    expect(flow.getSnapshot().stage).toEqual({ kind: 'knocked', chat: knocking });

    fake.decide.mockResolvedValue({ ...knocking, state: 'active' });
    await flow.decide(true);
    expect(fake.decide).toHaveBeenCalledWith('p1', 'c2', true);
    expect(flow.getSnapshot().stage.kind).toBe('in');
    flow.dispose();
  });

  it('turning a chat away starts over and says so', async () => {
    const fake = fakeApi();
    const knocking = chat({ id: 'c2', platform: 'telegram', display_name: 'Spam', state: 'asking' });
    fake.start.mockResolvedValue({
      link: { id: 'l3', purpose: 'knock', platform: 'telegram', expires_at: '', state: 'waiting' },
      links: { group: 'https://t.me/b?startgroup=c', dm: 'https://t.me/b?start=c' },
    });
    fake.link.mockResolvedValue({ id: 'l3', purpose: 'knock', platform: 'telegram', expires_at: '', state: 'knocked', conversation: knocking });
    fake.decide.mockResolvedValue(knocking);
    const flow = new ChatAddFlow('p1', 'telegram', { api: asApi(fake) });
    await flow.load();
    await flow.telegramOpen(false, vi.fn());
    await flow.refresh();
    await flow.decide(false);
    expect(flow.getSnapshot()).toMatchObject({ stage: { kind: 'add' }, turnedAway: 'Spam' });
    flow.dispose();
  });

  it('WeCom: connects the bot, then hands out the code once it is active', async () => {
    const fake = fakeApi();
    const pending = { id: 'b1', platform: 'wecom' as const, display_name: 'Puppy bot', status: 'pending' };
    fake.connect.mockResolvedValue(pending);
    fake.start.mockResolvedValue({
      link: { id: 'l4', purpose: 'knock', platform: 'wecom', expires_at: '', state: 'waiting' },
      code: '482731',
    });
    const flow = new ChatAddFlow('p1', 'wecom', { api: asApi(fake) });
    await flow.load();
    await flow.wecomConnect(' bot-id ', ' s3cret ');
    expect(fake.connect).toHaveBeenCalledWith('p1', ' bot-id ', ' s3cret ');
    expect(flow.getSnapshot().stage.kind).toBe('connecting');

    fake.chats.mockResolvedValue(overview({ connections: [{ ...pending, status: 'active' }] }));
    fake.link.mockResolvedValue({ id: 'l4', purpose: 'knock', platform: 'wecom', expires_at: '', state: 'waiting' });
    await flow.refresh();
    expect(fake.start).toHaveBeenCalledWith('p1', 'wecom', 'b1');
    expect(flow.getSnapshot()).toMatchObject({ stage: { kind: 'waiting' }, started: { code: '482731' } });
    flow.dispose();
  });

  it('a wait lapses after ten minutes', async () => {
    let now = 1_000;
    const fake = fakeApi();
    fake.start.mockResolvedValue({
      link: { id: 'l3', purpose: 'knock', platform: 'telegram', expires_at: '', state: 'waiting' },
      links: { group: 'https://t.me/b?startgroup=c', dm: 'https://t.me/b?start=c' },
    });
    fake.link.mockResolvedValue({ id: 'l3', purpose: 'knock', platform: 'telegram', expires_at: '', state: 'waiting' });
    const flow = new ChatAddFlow('p1', 'telegram', { api: asApi(fake), now: () => now });
    await flow.load();
    await flow.telegramOpen(true, vi.fn());
    now += WAIT_MS;
    await flow.refresh();
    expect(flow.getSnapshot().stage.kind).toBe('lapsed');
    flow.dispose();
  });

  it('a person who may not manage the machine is told so', async () => {
    const fake = fakeApi({ can_manage: false });
    const flow = new ChatAddFlow('p1', null, { api: asApi(fake) });
    await flow.load();
    expect(flow.getSnapshot()).toMatchObject({ known: true, canManage: false, platform: 'telegram' });
    flow.dispose();
  });
});

describe('Add to chat UI', () => {
  beforeEach(() => {
    api.raw.mockReset();
    resetWorkspacePreferencesForTests();
    forgetPlatformsForTest();
  });
  afterEach(() => resetWorkspacePreferencesForTests());

  it('scopes settings to the selected computer, ignores late responses and removes only its channel', async () => {
    let delayed!: (value: ChatsOverview) => void;
    api.raw.mockImplementationOnce(() => new Promise(resolve => { delayed = resolve; }))
      .mockResolvedValueOnce(overview({ conversations: [chat()] }))
      .mockResolvedValueOnce({}).mockResolvedValueOnce(overview());
    const confirmation = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      render(<SlackIntegration machines={[{ id: 'one', name: 'Alpha' }, { id: 'two', name: 'Beta' }]} />);
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'two' } });
      expect(await screen.findByText('#design')).toBeTruthy();
      await act(async () => delayed(overview({ conversations: [chat({ display_name: '#other' })] })));
      expect(screen.queryByText('#other')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
      await waitFor(() => expect(screen.queryByText('#design')).toBeNull());
      expect(api.raw).toHaveBeenCalledWith('/api/v1/projects/two/chat-apps/conversations/c1', { method: 'DELETE' });
    } finally { confirmation.mockRestore(); }
  });

  it('lists the apps this Cloud offers as a submenu', async () => {
    rememberPlatforms('p1', ['telegram', 'slack']);
    const onPick = vi.fn();
    render(<AddToChatMenuItem projectId="p1" onPick={onPick} />);
    fireEvent.click(screen.getByRole('menuitem', { name: /Add to chat/ }));
    expect(screen.queryByRole('menuitem', { name: 'Slack' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Telegram' }));
    expect(onPick).toHaveBeenCalledWith('telegram');
  });

  it('shows the Slack channels, filters them and puts the Agent in (in Chinese)', async () => {
    setAdeLanguage('zh');
    const fake = fakeApi({ connections: [SLACK_WS] });
    const onClose = vi.fn();
    render(
      <AddToChatDialog
        target={{ projectId: 'p1', platform: 'slack' }}
        machineName="Trash can"
        onClose={onClose}
        flowFactory={target => new ChatAddFlow(target.projectId, target.platform, { api: asApi(fake) })}
      />,
    );
    expect(await screen.findByText('design')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: '接入频道' })).toBeTruthy();
    expect(screen.queryByLabelText('谁能提问')).toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.getByText('在另一个项目里')).toBeTruthy();
    expect(screen.getByText('已在这里')).toBeTruthy();
    expect(screen.getByText('8 人')).toBeTruthy();
    expect((screen.getByRole('radio', { name: /launch/ }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('搜索频道'), { target: { value: '#ops' } });
    expect(screen.queryByText('design')).toBeNull();
    fireEvent.change(screen.getByLabelText('搜索频道'), { target: { value: '' } });

    fireEvent.click(screen.getByRole('radio', { name: /design/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '放进 #design' }));
    });
    expect(fake.bind).toHaveBeenCalledWith('p1', 'w1', 'C1', 'members', 'zh');
    await waitFor(() => expect(screen.getByText('Agent 已进入 #design')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('says when this Cloud has no chat apps', async () => {
    const fake = fakeApi({ platforms: [] });
    render(
      <AddToChatDialog
        target={{ projectId: 'p1', platform: null }}
        machineName="Trash can"
        onClose={vi.fn()}
        flowFactory={target => new ChatAddFlow(target.projectId, target.platform, { api: asApi(fake) })}
      />,
    );
    expect(await screen.findByText('Chat apps aren’t on for this Cloud yet.')).toBeTruthy();
  });
});
