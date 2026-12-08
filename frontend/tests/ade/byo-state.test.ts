import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCliAgentId, parseDiscoveredCli, type DiscoveredCli } from '@/features/ade/byo/api';
import { applyByoUpdate, finishByoRun, pendingByoRun, recordFromWire, recordToWire } from '@/features/ade/byo/byoRecord';
import { cliReadiness, EMPTY_BYO_PROJECT, preferredAuthMethod } from '@/features/ade/byo/readiness';
import { byoErrorText } from '@/features/ade/byo/errors';
import { cjkSpaced, resolveAdeLanguage, translateAde } from '@/features/ade/i18n';
import { startByoTurn } from '@/features/ade/byo/byoTurn';

const api = vi.hoisted(() => ({ raw: vi.fn() }));
vi.mock('@/lib/apiClient', () => ({ apiRawRequest: api.raw }));

const signedIn: DiscoveredCli = {
  id: 'codex',
  installed: true,
  installable: true,
  version: '0.60.0',
  authState: 'logged_in',
  authMethods: ['device_code', 'loopback'],
  account: { label: 'me@example.com', email: 'me@example.com', plan: 'Plus' },
  models: [{ id: 'gpt-5.1-codex', label: 'GPT-5.1 Codex', reasoning: ['low', 'medium', 'high'], defaultReasoning: 'medium', isDefault: true }],
};

describe('BYO catalog parsing', () => {
  it('accepts only the three cloud CLIs', () => {
    expect(parseCliAgentId('cloud-byo-copilot')).toBe('copilot');
    expect(parseCliAgentId('byo:claude')).toBe('claude');
    expect(parseCliAgentId('opencode')).toBeNull();
  });

  it('reads a backend agent entry', () => {
    const cli = parseDiscoveredCli({
      id: 'codex',
      installed: true,
      auth_state: 'logged_in',
      auth_methods: ['device_code', 'loopback', 'other'],
      installed_version: '0.60.0',
      account: { email: 'me@example.com', plan: 'Plus' },
      models: [{ id: 'gpt-5.1-codex', display_name: 'GPT-5.1 Codex', reasoning: ['low', 'bogus', 'high'], default_reasoning: 'high', is_default: true }],
    });
    expect(cli).toMatchObject({ id: 'codex', version: '0.60.0', authMethods: ['device_code', 'loopback'] });
    expect(cli?.models[0]).toEqual({ id: 'gpt-5.1-codex', label: 'GPT-5.1 Codex', reasoning: ['low', 'high'], defaultReasoning: 'high', isDefault: true });
  });
});

describe('readiness (desktop agent_compute/readiness.rs)', () => {
  it('walks preparing → needs sign-in → signing in → ready', () => {
    expect(cliReadiness({ ...EMPTY_BYO_PROJECT, loading: true }, 'codex').kind).toBe('preparing');
    const notInstalled = { ...signedIn, installed: false, authState: 'not_installed' as const, models: [] };
    const discovered = { ...EMPTY_BYO_PROJECT, discovered: true, clis: { codex: notInstalled } };
    expect(cliReadiness(discovered, 'codex')).toEqual({ kind: 'needs_sign_in', expired: false });
    expect(cliReadiness(discovered, 'claude').kind).toBe('not_offered');
    const signing = { ...discovered, authInFlight: { cli: 'codex' as const, sessionId: 's', mode: 'device_code', userCode: 'AB-12', authUrl: 'https://x' } };
    expect(cliReadiness(signing, 'codex')).toMatchObject({ kind: 'signing_in', code: 'AB-12' });
    expect(cliReadiness({ ...discovered, clis: { codex: signedIn } }, 'codex').kind).toBe('ready');
    expect(cliReadiness({ ...discovered, clis: { codex: { ...signedIn, authState: 'expired' } } }, 'codex')).toEqual({
      kind: 'needs_sign_in',
      expired: true,
    });
  });

  it('prefers device code when offered (Codex, Copilot) and the browser round trip otherwise', () => {
    expect(preferredAuthMethod(signedIn)).toBe('device_code');
    expect(preferredAuthMethod({ ...signedIn, authMethods: ['loopback'] })).toBe('loopback');
  });
});

describe('BYO run record', () => {
  it('folds streamed updates and settles the run', () => {
    let run = pendingByoRun({ runId: 'byo-1', sessionId: 'byo-session-1', projectId: 'p', cli: 'codex', prompt: 'hi', sequence: 1, userId: 'u' });
    run = applyByoUpdate(run, { kind: 'assistant_delta', text: 'Hel' });
    run = applyByoUpdate(run, { kind: 'tool_started', callId: 'c', name: 'bash', input: { command: 'ls' } });
    run = applyByoUpdate(run, { kind: 'assistant_delta', text: 'lo' });
    run = applyByoUpdate(run, { kind: 'assistant_completed', text: 'lo' });
    expect(run.snapshot.text).toBe('Hello');
    run = finishByoRun(run, { kind: 'completed' });
    expect(run.state).toBe('succeeded');
    expect(run.tools?.[0].state).toBe('completed');
  });

  it('round-trips the wire record the desktop reads', () => {
    const run = finishByoRun(
      applyByoUpdate(
        pendingByoRun({ runId: 'byo-1', sessionId: 'byo-session-1', projectId: 'p', cli: 'claude', prompt: 'hi', sequence: 1, userId: 'u' }),
        { kind: 'assistant_delta', text: 'answer' },
      ),
      { kind: 'completed' },
    );
    const record = {
      sessionId: 'byo-session-1',
      projectId: 'p',
      cli: 'claude' as const,
      model: 'opus',
      reasoningEffort: 'high',
      title: 'hi',
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:01.000Z',
      updatedAtMs: 1,
      nextSeq: 2,
      providerSessions: { claude: 'native-1' },
      runs: [run],
    };
    const wire = recordToWire(record);
    expect(wire).toMatchObject({ session_id: 'byo-session-1', runtime_id: 'cloud-byo-claude' });
    const back = recordFromWire(JSON.parse(JSON.stringify(wire)), 'p');
    expect(back).toMatchObject({ sessionId: 'byo-session-1', cli: 'claude', model: 'opus', providerSessions: { claude: 'native-1' } });
    expect(back?.runs[0].snapshot.text).toBe('answer');
  });
});

describe('ADE i18n', () => {
  it('follows the browser when set to system', () => {
    expect(resolveAdeLanguage('system', ['zh-CN', 'en'])).toBe('zh');
    expect(resolveAdeLanguage('system', ['en-US', 'zh'])).toBe('en');
    expect(resolveAdeLanguage('system', ['fr'])).toBe('en');
    expect(resolveAdeLanguage('zh', ['en'])).toBe('zh');
  });

  it('spaces Latin names inside Chinese like the desktop', () => {
    expect(cjkSpaced('Trash can', 'zh')).toBe(' Trash can ');
    expect(cjkSpaced('这台云电脑', 'zh')).toBe('这台云电脑');
    expect(translateAde('zh', 'byo.firstUseTitle', { agent: 'Codex', computer: 'Trash can' })).toBe('第一次在 Trash can 上用 Codex');
    expect(translateAde('en', 'byo.signIn', { account: 'ChatGPT' })).toBe('Sign in to ChatGPT');
  });

  it('turns BYO error codes into sentences and leaves other text alone', () => {
    expect(byoErrorText('start_timed_out', 'zh')).toBe('云电脑启动超时，请点击重试。');
    expect(byoErrorText('rate limited', 'en')).toBe('rate limited');
  });
});

describe('startByoTurn', () => {
  beforeEach(() => {
    api.raw.mockReset();
  });

  it('falls back to the blocking /runs when the VM image has no thin executor', async () => {
    api.raw.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      if (path.endsWith('/exec/ticket')) {
        throw Object.assign(new Error('unsupported'), { status: 503, code: 'personal_agent_thin_executor_unsupported' });
      }
      if (path.endsWith('/runs') && init?.method === 'POST') {
        expect(JSON.parse(init.body ?? '{}')).toMatchObject({ agent_id: 'codex', reasoning_effort: null });
        return { status: 'completed', exit_code: 0, text: 'legacy answer' };
      }
      throw new Error(`unexpected ${path}`);
    });
    const updates: unknown[] = [];
    const handle = startByoTurn({
      projectId: 'p',
      runId: 'byo-1',
      vmKnownRunning: true,
      request: { cli: 'codex', prompt: 'hi', model: null, effort: 'minimal', providerSessionId: null },
      onUpdate: u => updates.push(u),
    });
    await expect(handle.done).resolves.toEqual({ kind: 'completed' });
    expect(updates).toEqual([{ kind: 'assistant_delta', text: 'legacy answer' }]);
  });
});
