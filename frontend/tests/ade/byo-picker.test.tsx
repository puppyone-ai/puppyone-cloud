import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ByoStatusStrip, ComposerSessionMenu } from '@/features/ade/bench/AdeAgentPicker';
import { byoStore } from '@/features/ade/byo/byoStore';
import { resetWorkspacePreferencesForTests, setAdeLanguage } from '@/lib/workspacePreferences';

const api = vi.hoisted(() => ({ raw: vi.fn() }));
vi.mock('@/lib/apiClient', () => ({ apiRawRequest: api.raw }));

function serveCapabilities(providers: unknown[]) {
  api.raw.mockImplementation(async (path: string) => {
    if (path.includes('/host/capabilities')) {
      return { online: true, machine_state: 'running', capabilities: { machineKind: 'cloud', providers } };
    }
    throw new Error(`unexpected ${path}`);
  });
}

const codexSignedOut = { id: 'codex', installed: true, auth_state: 'needs_auth', auth_methods: ['device_code'] };
const claudeMissing = { id: 'claude', installed: false, installable: true, auth_state: 'not_installed' };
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

describe('cloud CLI picker and status strip (Host capabilities)', () => {
  beforeEach(() => {
    api.raw.mockReset();
    byoStore.resetForTests();
    resetWorkspacePreferencesForTests();
    setAdeLanguage('en');
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists Codex, Claude Code and GitHub Copilot from Host capabilities, and the ready one’s models', async () => {
    serveCapabilities([codexSignedOut, claudeMissing, copilotReady]);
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

  it('tells the user to sign in from the PuppyOne Desktop App terminal and refreshes on demand', async () => {
    let signedIn = false;
    api.raw.mockImplementation(async (path: string) => {
      if (path.includes('/host/capabilities')) {
        return {
          online: true,
          machine_state: 'running',
          capabilities: {
            providers: [
              signedIn
                ? { ...codexSignedOut, auth_state: 'logged_in', models: [{ id: 'gpt-5.1-codex', is_default: true }] }
                : codexSignedOut,
            ],
          },
        };
      }
      throw new Error(`unexpected ${path}`);
    });
    render(<ByoStatusStrip projectId="p1" cli="codex" computerName="Trash can" queued />);
    await screen.findByText('First time using Codex on Trash can');
    expect(screen.getByText(/Open Trash can in PuppyOne Desktop, select Codex and sign in to ChatGPT in the terminal/i)).toBeTruthy();
    signedIn = true;
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  });

  it('shows desktop terminal sign-in guidance in Chinese', async () => {
    setAdeLanguage('zh');
    serveCapabilities([claudeMissing]);
    render(<ByoStatusStrip projectId="p2" cli="claude" computerName={null} queued={false} />);
    await screen.findByText('在这台云电脑上设置 Claude Code');
    expect(screen.getByText(/在 PuppyOne 桌面端打开这台云电脑，选择 Claude Code，在打开的终端里登录 Claude/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '重新检查' })).toBeTruthy();
  });
});
