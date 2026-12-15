import { describe, expect, it } from 'vitest';
import { parseCliAgentId, parseDiscoveredCli, type DiscoveredCli } from '@/features/ade/byo/api';
import { terminalStateOf } from '@/features/ade/byo/byoRecord';
import { cliReadiness, EMPTY_BYO_PROJECT, preferredAuthMethod } from '@/features/ade/byo/readiness';
import { byoErrorText } from '@/features/ade/byo/errors';
import { cjkSpaced, resolveAdeLanguage, translateAde } from '@/features/ade/i18n';
import { makeRun } from '../agent/fixtures';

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

  it('reads a Host ProviderCapability entry (snake_case or camelCase)', () => {
    const cli = parseDiscoveredCli({
      id: 'codex',
      installed: true,
      authenticated: true,
      authMethods: ['device_code', 'loopback', 'other'],
      version: '0.60.0',
      account: { email: 'me@example.com', plan: 'Plus' },
      models: [{ id: 'gpt-5.1-codex', displayName: 'GPT-5.1 Codex', reasoningLevels: ['low', 'bogus', 'high'], defaultReasoning: 'high', isDefault: true }],
    });
    expect(cli).toMatchObject({ id: 'codex', authState: 'logged_in', version: '0.60.0', authMethods: ['device_code', 'loopback'] });
    expect(cli?.models[0]).toEqual({ id: 'gpt-5.1-codex', label: 'GPT-5.1 Codex', reasoning: ['low', 'high'], defaultReasoning: 'high', isDefault: true });
  });
});

describe('readiness (desktop agent_compute/readiness.rs)', () => {
  it('walks preparing → setup → needs sign-in → signing in → ready', () => {
    expect(cliReadiness({ ...EMPTY_BYO_PROJECT, loading: true }, 'codex').kind).toBe('preparing');
    const notInstalled = { ...signedIn, installed: false, authState: 'not_installed' as const, models: [] };
    const discovered = { ...EMPTY_BYO_PROJECT, discovered: true, clis: { codex: notInstalled } };
    expect(cliReadiness(discovered, 'codex')).toEqual({ kind: 'needs_setup' });
    const signedOut = { ...signedIn, authState: 'needs_auth' as const };
    expect(cliReadiness({ ...discovered, clis: { codex: signedOut } }, 'codex')).toEqual({ kind: 'needs_sign_in', expired: false });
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

describe('BYO run terminal state helper', () => {
  it('maps AgentRun terminal states consistently', () => {
    expect(terminalStateOf([makeRun({ state: 'succeeded' })])).toBe('completed');
    expect(terminalStateOf([makeRun({ state: 'stopped' })])).toBe('interrupted');
    expect(terminalStateOf([makeRun({ state: 'failed' })])).toBe('failed');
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
