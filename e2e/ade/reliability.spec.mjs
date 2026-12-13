import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const url = '/tests/browser/ade.html';
test('two real tabs sharing one card restore only their own unsubmitted input', async ({ page, context }) => {
  const second = await context.newPage();
  const path = `${url}?scope=${randomUUID()}`;
  const tabs = [page, second];
  const drafts = ['first draft 你好', 'second draft 📝'];
  for (const [index, tab] of tabs.entries()) {
    await tab.goto(path);
    await expect(tab.locator('.ade-assistant-prose strong')).toHaveText('Alpha 完成');
    await tab.getByRole('textbox').fill(drafts[index]);
  }
  for (const [index, tab] of tabs.entries()) {
    await tab.reload();
    await expect(tab.locator('.ade-assistant-prose strong')).toHaveText('Alpha 完成');
    await expect(tab.getByRole('textbox')).toHaveValue(drafts[index]);
  }
});

test('1,000 rendered turns: bounded DOM and input-to-next-frame cost', async ({ page }, info) => {
  await page.goto(`${url}?history=1000`);
  const pairs = page.locator('.ade-turn-pair');
  await expect(pairs).toHaveCount(1000, { timeout: 15_000 });
  await expect(pairs.first()).toContainText('Answer 0');
  await expect(pairs.last()).toContainText('Answer 999');
  await page.evaluate(async () => {
    await document.fonts.ready;
    window.timings = [];
    document.addEventListener('input', () => {
      const start = performance.now();
      requestAnimationFrame(() => window.timings.push(performance.now() - start));
    }, true);
  });
  const input = page.getByRole('textbox');
  const text = 'one hundred messages';
  await input.pressSequentially(text);
  await expect(input).toHaveValue(text);
  await page.waitForFunction(count => window.timings.length === count, text.length);
  const metrics = await page.evaluate(() => ({
    nodes: document.querySelectorAll('*').length,
    p95: window.timings.sort((a, b) => a - b)[Math.ceil(window.timings.length * 0.95) - 1],
  }));
  await info.attach('input-metrics', { body: JSON.stringify(metrics), contentType: 'application/json' });
  expect(metrics.nodes).toBeLessThan(30000);
  // Dev build on shared CI. The deterministic render counter also runs in Vitest.
  expect(metrics.p95).toBeLessThan(150);
});

test('six live panes: bounded listeners, stable input and exactly-once delivery', async ({ page }, info) => {
  const hours = Number(process.env.ADE_SOAK_HOURS ?? 0);
  if (!Number.isFinite(hours) || hours < 0 || hours > 8) throw new Error('ADE_SOAK_HOURS must be 0–8');
  const duration = hours * 3600000;
  test.setTimeout(duration + 90000);
  await page.setViewportSize({ width: 1600, height: 1100 });
  await page.goto(`${url}?six&live`);
  await expect(page.locator('.ade-assistant-prose strong')).toHaveCount(6);
  const input = page.getByRole('textbox').last();
  await input.fill('typing here');
  const cdp = await page.context().newCDPSession(page);
  const start = Date.now();
  const stats = [];
  for (let batch = 1; batch <= 4 || Date.now() - start < duration; batch++) {
    // A long run samples at most once a minute. Bound transcript growth separately
    // from the number of reconnects, listeners and retained document nodes.
    if (batch > 4) await page.waitForFunction(t => Date.now() >= t, Math.min(start + duration, start + (batch - 4) * 60000), { polling: 1000, timeout: 65000 });
    await page.evaluate(n => {
      for (let lane = 1; lane <= 6; lane++) {
        for (let i = 0; i < n; i++) window.appendReply(`session-${lane}`, ` lane${lane}🚀`);
      }
    }, batch <= 4 ? 32 : 1);
    const count = batch <= 4 ? batch * 32 : batch + 124;
    await page.waitForFunction(n => [...document.querySelectorAll('.ade-assistant-prose')].every(el => el.textContent.split('🚀').length === n + 1), count);
    await cdp.send('HeapProfiler.collectGarbage');
    const counters = await cdp.send('Memory.getDOMCounters');
    const { usedSize } = await cdp.send('Runtime.getHeapUsage');
    stats.push({ batch, usedSize, ...counters });
    expect(counters.jsEventListeners).toBeLessThanOrEqual(stats[0].jsEventListeners + 30);
    expect(counters.nodes).toBeLessThanOrEqual(stats[0].nodes + 250);
    expect(usedSize).toBeLessThan(stats[0].usedSize + 20 * 1024 * 1024);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('typing here');
  }
  const lanes = await page.locator('.ade-assistant-prose').evaluateAll(els => els.map(el => [...new Set(el.textContent.match(/lane\d/g))]));
  expect(lanes.sort()).toEqual(Array.from({ length: 6 }, (_, i) => [`lane${i + 1}`]));
  await info.attach('retention', { body: JSON.stringify(stats), contentType: 'application/json' });
});
