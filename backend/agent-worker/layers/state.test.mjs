import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  COMPUTER_USE_FAILED_PROMPT,
  COMPUTER_USE_NOT_ENABLED_PROMPT,
  COMPUTER_USE_PROMPT,
  computerUsePromptForState,
} from '../screen/supervisor.mjs';
import { shouldStartLayersHelper } from '../sprites-init.mjs';
import { computeComputerUseState, readComputerUseState } from './state.mjs';

test('computeComputerUseState computes all four states, ETA countdown, dead PID recovery, and 10-minute retry window', () => {
  const now = Date.parse('2026-12-08T10:20:00Z');

  // Missing plan -> null (legacy VM fallback)
  assert.equal(computeComputerUseState({ plan: null, desktopReceipt: null, nowMs: now }), null);

  // Pending plan -> preparing
  const pending = computeComputerUseState({
    plan: { layers: { desktop: { version: 1, allowed: false, reason: 'pending' } } },
    desktopReceipt: null,
    nowMs: now,
  });
  assert.equal(pending.state, 'preparing');
  assert.equal(pending.reason, 'pending');

  // Not entitled -> not_enabled
  const notEntitled = computeComputerUseState({
    plan: { layers: { desktop: { version: 1, allowed: false, reason: 'not_entitled' } } },
    desktopReceipt: null,
    nowMs: now,
  });
  assert.deepEqual(notEntitled, { state: 'not_enabled', eta_seconds: null, reason: 'not_entitled' });

  const entitledPlan = { layers: { desktop: { version: 1, allowed: true, reason: null } } };

  // Allowed + ready receipt matching version -> ready
  const ready = computeComputerUseState({
    plan: entitledPlan,
    desktopReceipt: { id: 'desktop', version: 1, state: 'ready' },
    nowMs: now,
  });
  assert.deepEqual(ready, { state: 'ready', eta_seconds: 0, reason: null });

  // Allowed + live installing receipt -> preparing with countdown ETA
  const installing = computeComputerUseState({
    plan: entitledPlan,
    desktopReceipt: {
      id: 'desktop',
      version: 1,
      state: 'installing',
      pid: 12345,
      started_at: '2026-12-08T10:19:00Z',
    },
    nowMs: now,
    defaultEtaSeconds: 265,
    isAlive: () => true,
  });
  assert.equal(installing.state, 'preparing');
  assert.equal(installing.eta_seconds, 205);

  // Stale installing receipt whose PID died (e.g. cold sleep) -> failed within 10m
  const deadInstall = computeComputerUseState({
    plan: entitledPlan,
    desktopReceipt: {
      id: 'desktop',
      version: 1,
      state: 'installing',
      pid: 999999,
      started_at: '2026-12-08T10:19:00Z',
    },
    nowMs: now,
    isAlive: () => false,
  });
  assert.equal(deadInstall.state, 'failed');

  // Failed receipt within 10m -> failed; after 10m -> preparing (retryable)
  const recentFail = computeComputerUseState({
    plan: entitledPlan,
    desktopReceipt: {
      id: 'desktop',
      version: 1,
      state: 'failed',
      finished_at: '2026-12-08T10:15:00Z',
      error: 'apt error',
    },
    nowMs: now,
  });
  assert.equal(recentFail.state, 'failed');

  const agedFail = computeComputerUseState({
    plan: entitledPlan,
    desktopReceipt: {
      id: 'desktop',
      version: 1,
      state: 'failed',
      finished_at: '2026-12-08T10:09:00Z',
      error: 'apt error',
    },
    nowMs: now,
  });
  assert.equal(agedFail.state, 'preparing');
  assert.equal(agedFail.reason, 'retryable');
});

test('computerUsePromptForState produces exact architecture guidance for all four states', () => {
  assert.equal(computerUsePromptForState({ state: 'ready' }), COMPUTER_USE_PROMPT);
  const prep = computerUsePromptForState({ state: 'preparing', eta_seconds: 120 });
  assert.match(prep, /being prepared on this cloud computer \(about 120 s\)/);
  assert.ok(prep.includes(COMPUTER_USE_PROMPT));
  assert.equal(computerUsePromptForState({ state: 'failed' }), COMPUTER_USE_FAILED_PROMPT);
  assert.equal(computerUsePromptForState({ state: 'not_enabled' }), COMPUTER_USE_NOT_ENABLED_PROMPT);
});

test('readComputerUseState reads disk-backed layer state from plan.json and triggers sprites-init helper', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'puppyone-state-disk-'));
  try {
    // 1. Entitled preparing -> preparing state from disk even without env vars
    await writeFile(
      join(dir, 'plan.json'),
      JSON.stringify({ written_at: new Date().toISOString(), layers: { desktop: { version: 1, allowed: true, reason: null } } }),
    );
    const st = readComputerUseState({ stateDir: dir });
    assert.equal(st.state, 'preparing');

    // 2. Not enabled -> not_enabled state from disk
    await writeFile(
      join(dir, 'plan.json'),
      JSON.stringify({ written_at: new Date().toISOString(), layers: { desktop: { version: 1, allowed: false, reason: 'not_entitled' } } }),
    );
    const stDisabled = readComputerUseState({ stateDir: dir });
    assert.equal(stDisabled.state, 'not_enabled');

    // 3. sprites-init helper trigger predicate
    assert.equal(shouldStartLayersHelper({ PUPPYONE_SPRITES_API_VERSION: 'v1' }, { runScriptExists: true }), true);
    assert.equal(shouldStartLayersHelper({ PUPPYONE_SPRITES_API_VERSION: 'v2' }, { runScriptExists: true }), false);
    assert.equal(shouldStartLayersHelper({ PUPPYONE_SPRITES_API_VERSION: 'v1' }, { runScriptExists: false }), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
