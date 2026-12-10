import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ByoStatusStrip, ComposerSessionMenu } from '@/features/ade/bench/AdeAgentPicker';
import { byoStore } from '@/features/ade/byo/byoStore';
import { resetWorkspacePreferencesForTests, setAdeLanguage } from '@/lib/workspacePreferences';

const api = vi.hoisted(() => ({ raw: vi.fn() }));
vi.mock('@/lib/apiClient', () => ({ apiRawRequest: api.raw }));

const RUNNING = { personal_agent: { id: 'vm-1', state: 'running' } };

function serve(agents: unknown[], extra: (path: string, init?: { method?: string; body?: string }) => unknown = () => undefined) {
  api.raw.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    const answer = extra(path, init);
    if (answer !== undefined) return answer;
    if (path.endsWith('/agent-compute/open') || path.endsWith('/agent-compute')) return RUNNING;
    if (path.endsWith('/agent-compute/agents')) return { agents };
    const one = /\/agents\/(\w+)$/.exec(path);
    if (one) return agents.find(a => (a as { id: string }).id === one[1]) ?? null;
    throw new Error(`unexpected ${path}`);
  });
}

const codexSignedOut = { id: 'codex', installed: true, auth_state: 'needs_auth', auth_methods: ['device_code', 'loopback'] };
const claudeMissing = { id: 'claude', installed: false, installable: true, auth_state: 'not_installed', auth_methods: ['loopback'] };
const copilotReady = {
  id: 'copilot',
  installed: true,
  auth_state: 'logged_in',
  account: { label: 'octocat' },
  models: [
    { id: 'gpt-5', display_name: 'GPT-5', reasoning: ['low', 'medium', 'high'], default_reasoning: 'medium', is_default: true },
    { id: 'claude-sonnet-4.5', display_name: 'Claude Sonnet 4.5' },
  ],
};

describe('cloud CLI picker and status strip', () => {
  beforeEach(() => {
    api.raw.mockReset();
    byoStore.resetForTests();
    resetWorkspacePreferencesForTests();
    setAdeLanguage('en');
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists Codex, Claude Code and GitHub Copilot with their state, and the ready one’s models', async () => {
    serve([codexSignedOut, claudeMissing, copilotReady]);
    const onSelectCli = vi.fn();
    render(
      <ComposerSessionMenu
        projectId="p1"
        dark={false}
        open
        hostedAgents={[]}
        providerKind="byo"
        selectedAgentId={null}
        selectedCli="copilot"
        selectedModel={null}
        reasoningEffort={null}
        onToggle={() => {}}
        onClose={() => {}}
        onSelectHosted={() => {}}
        onSelectCli={onSelectCli}
        onSelectModel={() => {}}
        onSelectReasoningEffort={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'GPT-5' })).toBeTruthy());
    const rows = screen.getAllByRole('menuitem').map(row => row.getAttribute('data-cli')).filter(Boolean);
    expect(rows).toEqual(['codex', 'claude', 'copilot']);
    expect(screen.queryByText(/OpenCode/)).toBeNull();
    expect(screen.getByRole('menuitem', { name: /Codex/ }).textContent).toContain('Sign in');
    expect(screen.getByRole('group', { name: 'Reasoning' }).textContent).toBe('LowMediumHigh');
    expect(screen.getByRole('button', { name: 'Medium' }).getAttribute('data-active')).toBe('true');
    fireEvent.click(screen.getByRole('menuitem', { name: /Claude Code/ }));
    expect(onSelectCli).toHaveBeenCalledWith('claude');
  });

  it('signs in with a device code: install-free, opens the page, shows the code, then is ready', async () => {
    let signedIn = false;
    serve([codexSignedOut], (path, init) => {
      if (path.endsWith('/agents/codex/auth/start')) {
        expect(JSON.parse(init?.body ?? '{}')).toEqual({ method: 'device_code' });
        return { session_id: 'auth-1', auth_url: 'https://auth.openai.com/device', user_code: 'ABCD-1234', mode: 'device_code' };
      }
      if (path.includes('/agents/codex/auth/status')) {
        signedIn = true;
        return { status: 'logged_in', auth_state: 'logged_in' };
      }
      if (path.endsWith('/agents/codex') && signedIn) {
        return { ...codexSignedOut, auth_state: 'logged_in', models: [{ id: 'gpt-5.1-codex', is_default: true }] };
      }
      return undefined;
    });
    const tab = { closed: false, opener: {}, location: { href: '' }, close: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<ByoStatusStrip projectId="p1" cli="codex" computerName="Trash can" queued />);
      const button = await screen.findByRole('button', { name: 'Sign in to ChatGPT' });
      expect(screen.getByText('First time using Codex on Trash can')).toBeTruthy();
      expect(screen.getByText(/Your message sends when it/)).toBeTruthy();
      fireEvent.click(button);
      expect(open).toHaveBeenCalledWith('about:blank', '_blank');
      await screen.findByText('ABCD-1234');
      expect(tab.location.href).toBe('https://auth.openai.com/device');
      expect(tab.opener).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    } finally {
      vi.useRealTimers();
    }
  });

  it('finishes a Claude sign-in from the pasted localhost address, in Chinese', async () => {
    setAdeLanguage('zh');
    let signedIn = false;
    serve([claudeMissing], (path, init) => {
      if (path.endsWith('/agents/claude/install')) return {};
      if (path.endsWith('/agents/claude') && !signedIn) return { ...claudeMissing, installed: true, auth_state: 'needs_auth' };
      if (path.endsWith('/agents/claude/auth/start')) {
        return { session_id: 'auth-2', auth_url: 'https://claude.ai/oauth/authorize?x=1', callback_port: 54545, mode: 'loopback' };
      }
      if (path.endsWith('/agents/claude/auth/callback')) {
        expect(JSON.parse(init?.body ?? '{}')).toEqual({ session_id: 'auth-2', callback_url: 'http://localhost:54545/callback?code=c' });
        signedIn = true;
        return { status: 'logged_in', auth_state: 'logged_in' };
      }
      if (path.endsWith('/agents/claude') && signedIn) {
        return { ...claudeMissing, installed: true, auth_state: 'logged_in', models: [{ id: 'opus', is_default: true }] };
      }
      return undefined;
    });
    vi.spyOn(window, 'open').mockReturnValue(null);
    render(<ByoStatusStrip projectId="p2" cli="claude" computerName={null} queued={false} />);
    const signIn = await screen.findByRole('button', { name: '登录 Claude' });
    expect(screen.getByText('第一次在这台云电脑上用 Claude Code')).toBeTruthy();
    fireEvent.click(signIn);
    const input = await screen.findByRole('textbox');
    fireEvent.change(input, { target: { value: 'http://localhost:54545/callback?code=c' } });
    fireEvent.click(screen.getByRole('button', { name: '完成登录' }));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    expect(api.raw.mock.calls.some(([path]) => String(path).endsWith('/agents/claude/install'))).toBe(true);
  });
});
