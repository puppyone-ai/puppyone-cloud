import { test, expect } from '@playwright/test';
import {
  collectPageErrors,
  openAdeSession,
  requireStagingConfig,
} from './support.mjs';

// Package 7.5: Browser-level Chinese IME test — pressing Enter to pick a candidate must NOT submit the message.
test('7.5 does not submit the composer message when pressing Enter during Chinese IME composition', async ({
  page,
}) => {
  const config = requireStagingConfig();
  const pageErrors = collectPageErrors(page);

  await openAdeSession(page, config);

  const newChatBtn = page.locator('.ade-chosen-header-new').first();
  await expect(newChatBtn).toBeVisible({ timeout: 20_000 });
  await newChatBtn.click();

  const textarea = page.locator('.ade-composer-textarea').first();
  await expect(textarea).toBeVisible({ timeout: 15_000 });

  const submitRequests = [];
  const onRequest = req => {
    if (req.method() !== 'POST') return;
    const pathname = new URL(req.url()).pathname;
    if (
      pathname.endsWith('/api/v1/agents/runs') ||
      pathname.endsWith('/agent-compute/runs') ||
      pathname.endsWith('/agent-compute/exec/ticket')
    ) {
      submitRequests.push({ url: req.url(), body: req.postData() ?? '' });
    }
  };
  page.on('request', onRequest);

  const cdp = await page.context().newCDPSession(page);

  // 1. Real Chromium IME composition: type pinyin "nihao", press Enter while composing, then commit "你好".
  await textarea.click();
  await cdp.send('Input.imeSetComposition', {
    text: 'nihao',
    selectionStart: 5,
    selectionEnd: 5,
  });

  // Pressing Enter while the IME is active (keyCode 229 / isComposing=true) must NOT send the message.
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 229,
    nativeVirtualKeyCode: 229,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 229,
    nativeVirtualKeyCode: 229,
  });

  // Also test standard Chromium composition Enter event (isComposing: true, key: 'Enter').
  await textarea.evaluate(el => {
    el.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });

  // Commit the Chinese candidate "你好" and clear the active composition.
  await cdp.send('Input.insertText', { text: '你好' });
  await cdp.send('Input.imeSetComposition', {
    text: '',
    selectionStart: 0,
    selectionEnd: 0,
  });

  await expect(textarea).toHaveValue('你好');

  // 2. Safari post-composition edge case: isComposing is already false, but keyCode is still 229.
  await textarea.evaluate(el => {
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      isComposing: false,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, 'keyCode', { value: 229 });
    el.dispatchEvent(event);
  });

  // Give React microtasks a brief tick and verify nothing was submitted.
  await expect(textarea).toHaveValue('你好');
  await expect(page.locator('.ade-user-turn')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Starting', exact: true })).toHaveCount(0);
  expect(submitRequests, 'Composing Enter must not fire any agent run submission').toEqual([]);

  // 3. Positive control: once composition is finished, a plain Enter DOES trigger submission.
  // Intercept /agents/runs so this IME test proves submission without spending LLM tokens on staging.
  let submittedPrompt = null;
  await page.route('**/api/v1/agents/runs', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    try {
      const payload = route.request().postDataJSON();
      submittedPrompt = payload?.prompt ?? null;
    } catch {
      submittedPrompt = '';
    }
    await route.fulfill({
      status: 202,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'ime-control-run',
        project_id: route.request().postDataJSON()?.project_id ?? 'proj',
        agent_id: route.request().postDataJSON()?.agent_id ?? 'agent',
        session_id: 'ime-control-session',
        request_id: route.request().postDataJSON()?.request_id ?? 'req',
        prompt: submittedPrompt ?? '你好',
        state: 'stopped',
        sequence: 1,
        stop_requested: true,
        snapshot: { text: '' },
        publication: null,
        tools: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }),
    });
  });

  await textarea.focus();
  await page.keyboard.press('Enter');

  // Either the intercepted run receives prompt "你好" or the composer transitions into submitting/waking state.
  await expect
    .poll(
      async () => {
        if (submittedPrompt === '你好') return true;
        if (await page.getByRole('button', { name: 'Starting', exact: true }).isVisible()) return true;
        return (await page.locator('.ade-user-turn .ade-user-text').count()) > 0;
      },
      { timeout: 20_000 },
    )
    .toBe(true);

  page.off('request', onRequest);
  expect(pageErrors, 'Chinese IME composition test should produce no uncaught page errors').toEqual([]);
});
