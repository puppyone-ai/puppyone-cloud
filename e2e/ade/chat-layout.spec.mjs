import { test, expect } from '@playwright/test';

for (const width of [360, 1100]) {
  test(`approval queue clears while still running at ${width}px, without losing scroll or draft`, async ({ page }) => {
    const small = width === 360;
    await page.setViewportSize({ width, height: 680 });
    await page.goto(`/tests/browser/ade.html?live&approvals&${small ? 'zh&dark' : 'split'}`);
    const pane = page.locator('.ade-pane').first();
    const dock = pane.locator('.ade-approval-dock');
    const preview = dock.locator('pre');
    const composer = pane.getByRole('textbox');
    await expect(preview).toContainText('review-first');
    await composer.fill('next message');
    await preview.evaluate(el => { el.scrollTop = el.scrollHeight; });
    expect(await preview.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    expect(await dock.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await dock.getByRole('button', { name: small ? '仅允许一次' : 'Allow once' }).click();
    await expect(preview).toContainText('review-next');
    expect(await preview.evaluate(el => el.scrollTop)).toBe(0);
    await dock.getByRole('button', { name: small ? '拒绝' : 'Deny' }).click();
    await expect(dock).toHaveCount(0);
    await expect(composer).toHaveValue('next message');
    await page.evaluate(() => window.appendReply('session-1', '\n\nstill streaming'));
    await expect(pane.locator('.ade-assistant-prose')).toContainText('still streaming');
    await expect.poll(() => pane.locator('.ade-transcript-scroll').evaluate(el =>
      Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop))).toBeLessThan(2);
    await expect(dock).toHaveCount(0);
  });
}

test('live output never moves a reader or steals a sibling selection', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 680 });
  await page.goto('/tests/browser/ade.html?split&live');
  await expect(page.locator('.ade-assistant-prose strong')).toHaveCount(2);
  const panes = page.locator('.ade-pane');
  const scroll = panes.first().locator('.ade-transcript-scroll');
  const other = panes.last().getByRole('textbox');
  await other.fill('next draft');
  await other.evaluate(input => input.setSelectionRange(1, 4));
  await scroll.evaluate(el => { el.scrollTop = 120; });
  const jump = panes.first().locator('.ade-jump-latest');
  await expect(jump).toHaveAttribute('data-visible', 'true');
  await page.evaluate(() => window.appendReply('session-1', '\n\nnew answer'));
  await expect(jump.locator('.ade-jump-unread-dot')).toHaveCount(1);
  await expect(panes.last()).not.toContainText('new answer');
  expect(await scroll.evaluate(el => el.scrollTop)).toBeCloseTo(120, 0);
  await expect(other).toBeFocused();
  expect(await other.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd))).toBe('ext');
  await jump.click();
  await expect.poll(() => scroll.evaluate(el => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop))).toBeLessThan(2);
  await expect(jump.locator('.ade-jump-unread-dot')).toHaveCount(0);
});

test('reflow pins the latest reply only when the reader was already at the bottom', async ({ page }) => {
  await page.setViewportSize({ width: 1250, height: 780 });
  await page.goto('/tests/browser/ade.html?zh&dark');
  await expect(page.locator('.ade-assistant-prose strong')).toHaveCount(1);
  expect(await page.evaluate(() => window.checkAdeLayout())).toEqual([]);
  await page.setViewportSize({ width: 360, height: 680 });
  await expect.poll(() => page.evaluate(() => window.checkAdeLayout())).toEqual([]);
  const scroll = page.locator('.ade-transcript-scroll');
  await scroll.evaluate(el => { el.scrollTop = 100; });
  await expect(page.locator('.ade-jump-latest')).toHaveAttribute('data-visible', 'true');
  await page.setViewportSize({ width: 760, height: 680 });
  await page.evaluate(() => window.checkAdeLayout());
  expect(await scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeGreaterThan(100);
});

test('IME Escape keeps the drag, but losing window focus cancels it and releases the mouse', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 680 });
  await page.goto('/tests/browser/ade.html?split');
  const sash = page.locator('.ade-split-sash');
  const { x, y, width } = await sash.boundingBox();
  await page.mouse.move(x + width / 2, y + 200);
  await page.mouse.down();
  await page.mouse.move(x + 105, y + 200);
  await expect.poll(async () => (await sash.boundingBox()).x).toBeGreaterThan(x + 80);
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true })));
  await expect(sash).toHaveAttribute('data-dragging', 'true');
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await expect(sash).toHaveAttribute('data-dragging', 'false');
  await page.mouse.move(x - 120, y + 200);
  await page.mouse.up();
  await expect.poll(async () => (await sash.boundingBox()).x).toBeCloseTo(x, 0);
});

for (const cancel of [true, false]) {
  test(`sash drag ${cancel ? 'cancels on Escape' : 'persists on mouseup'} without changing drafts`, async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 680 });
    await page.goto('/tests/browser/ade.html?split');
    await expect(page.locator('.ade-assistant-prose strong')).toHaveCount(2);
    const inputs = page.getByRole('textbox');
    await inputs.first().fill('左');
    await inputs.last().fill('右');
    const sash = page.locator('.ade-split-sash');
    const { x, y, width, height } = await sash.boundingBox();
    const hit = await sash.evaluate(el => {
      const r = el.getBoundingClientRect();
      return [-3, 0, 3].map(dx => document.elementFromPoint(r.x + r.width / 2 + dx, r.y + r.height / 2) === el);
    });
    expect(hit).toEqual([true, true, true]);
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await expect(sash).toHaveAttribute('data-dragging', 'true');
    await page.mouse.move(x + 115, y + height / 2);
    await expect.poll(async () => (await sash.boundingBox()).x).toBeGreaterThan(x + 90);
    if (cancel) await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(sash).toHaveAttribute('data-dragging', 'false');
    const moved = (await sash.boundingBox()).x;
    if (cancel) expect(moved).toBeCloseTo(x, 0);
    else expect(moved).toBeGreaterThan(x + 90);
    await expect(inputs.first()).toHaveValue('左');
    await expect(inputs.last()).toHaveValue('右');
  });
}

for (const [width, options] of [[360, 'zh&dark'], [760, ''], [900, 'split'], [1200, 'dark&split&zh']]) {
  test(`ADE chat ${width}px ${options || 'light'}`, async ({ page }) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewportSize({ width, height: 680 });
    await page.goto(`/tests/browser/ade.html?${options}`);
    const count = options.includes('split') ? 2 : 1;
    await expect(page.locator('.ade-assistant-prose strong')).toHaveCount(count);
    expect(await page.evaluate(() => window.checkAdeLayout())).toEqual([]);
    const inputs = page.getByRole('textbox');
    await inputs.first().fill('下一条草稿');
    if (count === 2) {
      await inputs.last().fill('Second draft');
      await expect(inputs.first()).toHaveValue('下一条草稿');
      await expect(inputs.last()).toHaveValue('Second draft');
    }
    expect(errors).toEqual([]);
  });
}
