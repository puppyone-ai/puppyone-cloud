import { test, expect } from '@playwright/test';
import {
  collectPageErrors,
  getActiveMachineId,
  requireStagingConfig,
  signInWithPassword,
  switchToAdeWithComputerGrid,
  waitForComputerGrid,
} from './support.mjs';

// Package 7.1: Sign in -> switch to ADE -> see computer grid -> reload remembers chosen computer.
test('7.1 switches to Web ADE, displays computer grid, and remembers the selected computer across reload', async ({
  page,
}) => {
  const config = requireStagingConfig();
  const pageErrors = collectPageErrors(page);

  await signInWithPassword(page, config);
  await switchToAdeWithComputerGrid(page, config);

  const { sidebar, tabs } = await waitForComputerGrid(page, { enterFromHome: true });
  const count = await tabs.count();
  expect(count, 'At least one Cloud Computer tile should appear in the computer grid').toBeGreaterThan(0);

  const initialMachineId = await getActiveMachineId(page);
  expect(initialMachineId).not.toBe('');

  // Prefer selecting a non-default computer so reload proves persistence rather than index-0 fallback.
  let targetIndex = 0;
  if (count >= 2) {
    for (let i = 0; i < count; i += 1) {
      if ((await tabs.nth(i).getAttribute('aria-selected')) === 'false') {
        targetIndex = i;
        break;
      }
    }
  } else {
    test.info().annotations.push({
      type: 'warning',
      description:
        'Staging account has only 1 Cloud Computer; provision >= 2 computers to prove non-default selection persistence.',
    });
  }

  const targetTab = tabs.nth(targetIndex);
  const targetName = (await targetTab.getAttribute('aria-label')) ?? '';
  expect(targetName.trim()).not.toBe('');

  await targetTab.click();
  await expect(targetTab).toHaveAttribute('aria-selected', 'true');

  if (count >= 2) {
    await expect
      .poll(async () => getActiveMachineId(page), { timeout: 15_000 })
      .not.toBe(initialMachineId);
  }

  const chosenMachineId = await getActiveMachineId(page);
  expect(chosenMachineId).not.toBe('');
  await expect(sidebar.locator('.ade-chosen-header-name')).toHaveText(targetName);

  // Confirm the selected computer was persisted in localStorage before reloading.
  await expect
    .poll(async () => {
      return page.evaluate(expectedId => {
        for (let i = 0; i < window.localStorage.length; i += 1) {
          const key = window.localStorage.key(i);
          if (!key || !key.startsWith('puppyone_ade_library_v1:')) continue;
          try {
            const parsed = JSON.parse(window.localStorage.getItem(key) || '{}');
            if (parsed.lastProjectId === expectedId) return true;
          } catch {
            // Ignore unrelated or malformed entries.
          }
        }
        return false;
      }, chosenMachineId);
    }, { timeout: 10_000 })
    .toBe(true);

  // Selection and storage update before the router leaves Home. Reload the
  // chosen computer only once its URL has committed, including on slow links.
  const computerPath = `/projects/${encodeURIComponent(chosenMachineId)}/data`;
  await expect(page).toHaveURL(url => url.pathname === computerPath);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.ade-shell[data-workspace-view="ade"]')).toBeVisible({ timeout: 30_000 });

  const reloaded = await waitForComputerGrid(page);
  await expect
    .poll(async () => getActiveMachineId(page), { timeout: 30_000 })
    .toBe(chosenMachineId);
  await expect(reloaded.sidebar.locator('.ade-chosen-header-name')).toHaveText(targetName);
  await expect(
    reloaded.grid.getByRole('tab', { name: targetName, exact: true }).first(),
  ).toHaveAttribute('aria-selected', 'true');

  expect(pageErrors, 'Web ADE shell flow should produce no uncaught page errors').toEqual([]);
});
