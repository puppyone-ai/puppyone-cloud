import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ByoStatusStrip } from '@/features/ade/bench/AdeAgentPicker';
import { byoStore } from '@/features/ade/byo/byoStore';
import { cliReadiness } from '@/features/ade/byo/readiness';
import { parseDiscoveredCli } from '@/features/ade/byo/api';

const raw = vi.hoisted(() => vi.fn());
vi.mock('@/lib/apiClient', () => ({ apiRawRequest: raw }));

const builtIn = { id: 'puppyone-agent', models: ['default'] };
const codex = {
  id: 'codex', displayName: 'Codex', billing: 'bring_own', models: ['m1'],
  modelInfos: [{ id: 'm1', displayName: 'Model 1', isDefault: true,
    reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' }],
};
const host = (...providers: unknown[]) => ({
  online: true, machine_state: 'running', stage: 'ready', capabilities: { machineKind: 'cloud', providers },
});

function respond(snapshot: unknown, catalog = ['codex', 'claude', 'copilot']) {
  raw.mockImplementation(async (url: string) => {
    if (url === '/api/v1/projects/bondi/agent-compute/catalog') return { agents: catalog.map(id => ({ id })) };
    if (url.startsWith('/api/v1/projects/bondi/host/capabilities?catalog=detailed')) return { code: 0, data: snapshot };
    throw new Error(url);
  });
}
const status = () => cliReadiness(byoStore.get('bondi'), 'codex').kind;
afterEach(() => {
  cleanup();
  byoStore.resetForTests();
});

describe('Web cloud computer readiness', () => {
  it('offers setup for a pinned CLI absent from runnable providers and rechecks after Desktop sign-in', async () => {
    respond(host(builtIn));
    render(<ByoStatusStrip projectId="bondi" computerName="Bondi" cli="codex" queued={false} />);
    expect(await screen.findByText('Set up Codex on Bondi')).toBeTruthy();
    expect(screen.getByText(/Open Bondi in PuppyOne Desktop/)).toBeTruthy();
    respond(host(builtIn, codex));
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await vi.waitFor(() => expect(status()).toBe('ready'));
    expect(screen.queryByRole('status')).toBeNull();
    expect(byoStore.get('bondi').clis.codex?.models).toEqual([{
      id: 'm1', label: 'Model 1', isDefault: true, reasoning: ['low', 'high'], defaultReasoning: 'high',
    }]);
  });

  it.each([
    [{ online: false, stage: 'connection', capabilities: null }, 'host_unreachable'],
    [{ online: true, stage: 'engine', capabilities: { providers: [] } }, 'host_engine_not_ready'],
    [{ online: true, capabilities: {} }, 'host_engine_not_ready'],
  ])('does not treat missing capabilities as a permanent refusal or reuse stale ready state', async (snapshot, reason) => {
    respond(host(codex));
    await byoStore.refresh('bondi');
    expect(status()).toBe('ready');
    respond(snapshot);
    await byoStore.refresh('bondi', { force: true });
    expect(status()).toBe('failed');
    expect(byoStore.get('bondi').lastError).toBe(reason);
    respond(host(codex));
    await byoStore.refresh('bondi');
    expect(status()).toBe('ready');
  });

  it('distinguishes an excluded CLI, a signed-out CLI and a provider without models', async () => {
    respond(host(builtIn), ['claude']);
    await byoStore.refresh('bondi');
    expect(status()).toBe('not_offered');
    respond(host({ ...codex, installed: true, authenticated: false }));
    await byoStore.refresh('bondi', { force: true });
    expect(status()).toBe('needs_sign_in');
    respond(host({ id: 'codex', displayName: 'Codex' }));
    await byoStore.refresh('bondi', { force: true });
    expect(status()).toBe('no_models');
  });

  it('maps canonical Host IDs and keeps explicit denials authoritative', () => {
    expect(parseDiscoveredCli({ id: 'github-copilot', models: ['m1'] })).toMatchObject({
      id: 'copilot', authState: 'logged_in', models: [{ id: 'm1' }],
    });
    expect(parseDiscoveredCli({ ...codex, available: false })).toMatchObject({ installed: false });
  });
});
