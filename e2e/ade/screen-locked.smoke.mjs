import { test, expect } from '@playwright/test';
import { collectPageErrors, ensureInspectorDrawerOpen, openAdeSession, requireStagingConfig } from './support.mjs';

// Deliberately a different check from both full streaming tests. A plan-locked
// account must see a clear upgrade affordance instead of a permanent spinner.
test('Screen shows a plan lock on the restricted QA account', async ({ page }) => {
  const errors = collectPageErrors(page);
  await openAdeSession(page, requireStagingConfig());
  const drawer = await ensureInspectorDrawerOpen(page);
  await drawer.locator('.ade-drawer-tabs').getByRole('button', { name: 'Screen', exact: true }).click();
  await expect(drawer.getByText('Upgrade to unlock Cloud Screen', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(drawer.getByRole('button', { name: 'Manage plan in Desktop', exact: true })).toBeEnabled();
  await expect(drawer.locator('canvas.ade-screen-canvas')).not.toBeVisible();
  expect(errors).toEqual([]);
});
