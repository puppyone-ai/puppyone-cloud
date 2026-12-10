import { test, expect } from '@playwright/test';
import {
  collectPageErrors,
  openAdeSession,
  requireStagingConfig,
  selectCheapestModelLabel,
} from './support.mjs';

const SHORT_PROMPT =
  'Reply with the single word PONG and nothing else. Maximum 5 words. Do not use any tools.';

async function selectAgentAndCheapestModel(page, config) {
  const trigger = page.locator('.ade-session-trigger').first();
  await expect(trigger).toBeVisible({ timeout: 20_000 });
  await trigger.click();

  const popover = page.locator('.ade-session-popover[role="menu"]');
  await expect(popover).toBeVisible({ timeout: 15_000 });

  const requestedAgent = config.chatAgent;
  if (requestedAgent && ['codex', 'claude', 'copilot'].includes(requestedAgent)) {
    const cliRow = popover.locator(`button.ade-session-model-row[data-cli="${requestedAgent}"]`);
    await expect(cliRow).toBeVisible({ timeout: 15_000 });
    await expect(cliRow).toBeEnabled({ timeout: 30_000 });
    await cliRow.click();
  } else {
    const hostedRows = popover.locator('button.ade-session-model-row:not([data-cli])');
    await expect
      .poll(async () => hostedRows.count(), { timeout: 15_000 })
      .toBeGreaterThan(0);
    await hostedRows.first().click();
  }

  // Selecting a hosted agent closes the popover; reopen it to choose the cheapest model and lowest reasoning effort.
  if (!(await popover.isVisible())) {
    await trigger.click();
    await expect(popover).toBeVisible({ timeout: 15_000 });
  }

  const modelChips = popover.locator('.ade-session-model-chips button.ade-session-chip-btn');
  await expect
    .poll(async () => modelChips.count(), {
      timeout: 30_000,
      message: 'Selected Agent should expose selectable model chips in the picker',
    })
    .toBeGreaterThan(0);

  const chipLabels = await modelChips.allInnerTexts();
  const chosenModel = selectCheapestModelLabel(chipLabels, config.chatModel);
  expect(chosenModel, 'A cheapest model chip should be selected').toBeTruthy();

  const targetChip = modelChips.filter({ hasText: chosenModel }).first();
  await targetChip.click();
  await expect(targetChip).toHaveAttribute('data-active', 'true');

  // Minimize reasoning tokens as well (Off -> Minimal -> Low).
  const reasoningGroup = popover.getByRole('group', { name: 'Reasoning' });
  if (await reasoningGroup.isVisible()) {
    for (const effortLabel of ['Off', 'Minimal', 'Low']) {
      const btn = reasoningGroup.getByRole('button', { name: effortLabel, exact: true });
      if ((await btn.count()) > 0) {
        await btn.first().click();
        await expect(btn.first()).toHaveAttribute('aria-pressed', 'true');
        break;
      }
    }
  }

  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden({ timeout: 10_000 });

  await expect(trigger).toContainText(chosenModel);
  return { chosenModel };
}

// Package 7.3: New chat -> pick Agent & cheapest model -> send short length-capped message -> receive reply.
test('7.3 starts a new chat, picks an Agent and cheapest model, sends a length-limited message, and receives a reply', async ({
  page,
}) => {
  const config = requireStagingConfig();
  const pageErrors = collectPageErrors(page);

  await openAdeSession(page, config);

  const newChatBtn = page.locator('.ade-chosen-header-new').first();
  await expect(newChatBtn).toBeVisible({ timeout: 20_000 });
  await newChatBtn.click();

  await expect(page.locator('.ade-launcher-heading')).toBeVisible({ timeout: 15_000 });

  await selectAgentAndCheapestModel(page, config);

  const textarea = page.locator('.ade-composer-textarea').first();
  await expect(textarea).toBeVisible({ timeout: 15_000 });
  await textarea.fill(SHORT_PROMPT);

  const sendBtn = page.getByRole('button', { name: 'Send message', exact: true });
  await expect(sendBtn).toBeEnabled({ timeout: 10_000 });
  await sendBtn.click();

  // Fail fast if submitting produced an error banner (e.g. backend 422 / auth / quota error).
  const errorLocator = page.locator('.ade-status-card[data-tone="danger"], .ade-launcher-error');
  const userText = page.locator('.ade-user-turn .ade-user-text').last();

  await expect
    .poll(
      async () => {
        if (await errorLocator.first().isVisible()) {
          const message = await errorLocator.first().innerText();
          throw new Error(`Chat submission surfaced an error banner: ${message.trim()}`);
        }
        return (await userText.isVisible()) && (await userText.innerText()).includes('PONG');
      },
      { timeout: 60_000, intervals: [500, 1000] },
    )
    .toBe(true);

  const assistantProse = page.locator('.ade-assistant-turn .ade-assistant-prose').last();
  const stopBtn = page.getByRole('button', { name: 'Stop', exact: true });

  await expect
    .poll(
      async () => {
        if (await errorLocator.first().isVisible()) {
          const message = await errorLocator.first().innerText();
          throw new Error(`Agent run failed with error banner: ${message.trim()}`);
        }
        if (!(await assistantProse.isVisible())) return false;
        if (await stopBtn.isVisible()) return false;
        const text = (await assistantProse.innerText()).trim();
        return text.length > 0;
      },
      { timeout: 120_000, intervals: [500, 1000, 2000] },
    )
    .toBe(true);

  const replyText = (await assistantProse.innerText()).trim();
  expect(replyText, 'Agent reply should answer the short PONG prompt').toMatch(/pong/i);
  expect(replyText.length, 'Length-limited reply should remain concise').toBeLessThan(200);

  expect(pageErrors, 'Chat flow should produce no uncaught page errors').toEqual([]);
});
