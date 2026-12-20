import { expect } from '@playwright/test';

export function getStagingConfig() {
  const baseUrl = (process.env.WEB_ADE_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const email = (process.env.WEB_ADE_TEST_EMAIL ?? '').trim();
  const password = process.env.WEB_ADE_TEST_PASSWORD ?? '';
  const projectId = (process.env.WEB_ADE_PROJECT_ID ?? '').trim();
  const markdownPath = (process.env.WEB_ADE_MARKDOWN_PATH ?? '').trim();
  const chatAgent = (process.env.WEB_ADE_CHAT_AGENT ?? '').trim().toLowerCase();
  const chatModel = (process.env.WEB_ADE_CHAT_MODEL ?? '').trim();

  const missing = [];
  if (!baseUrl) missing.push('WEB_ADE_BASE_URL');
  if (!email) missing.push('WEB_ADE_TEST_EMAIL');
  if (!password) missing.push('WEB_ADE_TEST_PASSWORD');

  return {
    ready: missing.length === 0,
    missing,
    baseUrl,
    email,
    password,
    projectId,
    markdownPath,
    chatAgent,
    chatModel,
  };
}

export function requireStagingConfig() {
  const config = getStagingConfig();
  if (!config.ready) {
    throw new Error(`Missing required Web ADE staging settings: ${config.missing.join(', ')}`);
  }
  return config;
}

export function collectPageErrors(page) {
  const errors = [];
  page.on('pageerror', error => {
    errors.push(error?.message || String(error));
  });
  return errors;
}

export async function signInWithPassword(page, config) {
  await page.goto(`${config.baseUrl}/login`, { waitUntil: 'domcontentloaded' });

  const emailInput = page.getByPlaceholder('Your email address');
  await expect(emailInput).toBeVisible({ timeout: 30_000 });
  await emailInput.fill(config.email);
  await page.getByRole('button', { name: 'Continue with email', exact: true }).click();

  const passwordInput = page.getByPlaceholder('Enter your password');
  await expect(passwordInput).toBeVisible({ timeout: 15_000 });
  await passwordInput.fill(config.password);

  const tokenResponsePromise = page.waitForResponse(
    response =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname.endsWith('/auth/v1/token'),
    { timeout: 30_000 },
  );
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const tokenResponse = await tokenResponsePromise;
  expect(tokenResponse.status(), 'Supabase password sign-in should succeed').toBeGreaterThanOrEqual(200);
  expect(tokenResponse.status(), 'Supabase password sign-in should succeed').toBeLessThan(300);

  await page.waitForURL(url => !new URL(url).pathname.startsWith('/login'), {
    timeout: 60_000,
    waitUntil: 'domcontentloaded',
  });
}

async function dismissWelcomeModalIfPresent(page) {
  const heading = page.getByRole('heading', { name: 'One workspace for every agent' });
  if (await heading.isVisible().catch(() => false)) {
    const skipBtn = page.getByRole('button', { name: 'Skip', exact: true });
    if (await skipBtn.isVisible().catch(() => false)) {
      await skipBtn.click();
      await expect(heading).toBeHidden({ timeout: 10_000 });
    }
  }
}

export async function switchToAdeWithComputerGrid(page, config) {
  await page.goto(`${config.baseUrl}/settings/experimental`, { waitUntil: 'domcontentloaded' });

  const adeCard = page.getByTestId('workspace-view-ade');
  await expect(adeCard).toBeVisible({ timeout: 30_000 });
  await expect(async () => {
    await dismissWelcomeModalIfPresent(page);
    if ((await adeCard.getAttribute('aria-pressed')) !== 'true') {
      await adeCard.click();
    }
    await expect(adeCard).toHaveAttribute('aria-pressed', 'true', { timeout: 2_000 });
  }).toPass({ timeout: 30_000 });

  const layoutGroup = page.getByRole('group', { name: 'Left sidebar layout' });
  const gridButton = layoutGroup.getByRole('button', { name: 'Computer grid', exact: true });
  await expect(gridButton).toBeVisible({ timeout: 15_000 });
  await expect(async () => {
    await dismissWelcomeModalIfPresent(page);
    if ((await gridButton.getAttribute('aria-pressed')) !== 'true') {
      await gridButton.click();
    }
    await expect(gridButton).toHaveAttribute('aria-pressed', 'true', { timeout: 2_000 });
  }).toPass({ timeout: 15_000 });

  await page.goto(`${config.baseUrl}/ade`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.ade-shell[data-workspace-view="ade"]')).toBeVisible({ timeout: 30_000 });
}

export async function waitForComputerGrid(page, { enterFromHome = false } = {}) {
  const sidebar = page.getByLabel('Agent sidebar');
  await expect(sidebar).toBeVisible({ timeout: 30_000 });
  await expect(sidebar).toHaveAttribute('data-layout', 'computer_grid');

  const grid = sidebar.getByRole('tablist', { name: 'Cloud Computers' });
  await expect(grid).toBeVisible({ timeout: 30_000 });
  const tabs = grid.getByRole('tab');
  await expect.poll(async () => tabs.count(), { timeout: 30_000 }).toBeGreaterThan(0);

  // /ade lands on Home, which deliberately has no active computer. Only
  // navigate on entry. A reload must restore the selection without a click.
  if (enterFromHome && await grid.locator('[data-home-nav][aria-current="page"]').isVisible()) {
    await tabs.first().click();
    await expect(grid.getByRole('tab', { selected: true })).toHaveCount(1);
  }

  const activeMarker = sidebar.locator('[data-active-machine]');
  await expect
    .poll(async () => (await activeMarker.getAttribute('data-active-machine')) ?? '', { timeout: 30_000 })
    .not.toBe('');

  return { sidebar, grid, tabs, activeMarker };
}

export async function getActiveMachineId(page) {
  const sidebar = page.getByLabel('Agent sidebar');
  return (await sidebar.locator('[data-active-machine]').getAttribute('data-active-machine')) ?? '';
}

/**
 * Ensures the desired Cloud Computer is active in the ADE shell.
 * When `projectId` is set, clicks through the computer tiles until the active
 * marker matches `projectId`.
 */
export async function selectTargetMachine(page, projectId) {
  const { tabs } = await waitForComputerGrid(page, { enterFromHome: true });
  if (!projectId) {
    return getActiveMachineId(page);
  }
  if ((await getActiveMachineId(page)) === projectId) {
    return projectId;
  }

  const count = await tabs.count();
  for (let i = 0; i < count; i += 1) {
    await tabs.nth(i).click();
    await expect(tabs.nth(i)).toHaveAttribute('aria-selected', 'true');
    const current = await getActiveMachineId(page);
    if (current === projectId) return current;
  }

  const available = await Promise.all(
    Array.from({ length: count }, (_, idx) => tabs.nth(idx).getAttribute('aria-label')),
  );
  throw new Error(
    `WEB_ADE_PROJECT_ID="${projectId}" was not found among ${count} Cloud Computers (${available.join(', ')})`,
  );
}

export async function ensureInspectorDrawerOpen(page) {
  const drawer = page.getByLabel('Computer inspector');
  const showBtn = page.getByRole('button', { name: 'Show right sidebar', exact: true });

  await expect
    .poll(
      async () => (await drawer.isVisible()) || (await showBtn.isVisible()),
      {
        timeout: 30_000,
        intervals: [200, 500],
        message: 'Expected Computer inspector drawer or Show right sidebar toggle to mount',
      },
    )
    .toBe(true);

  if (!(await drawer.isVisible()) && (await showBtn.isVisible())) {
    await showBtn.click();
  }
  await expect(drawer).toBeVisible({ timeout: 15_000 });
  return drawer;
}

export async function openAdeSession(page, config) {
  await signInWithPassword(page, config);
  await switchToAdeWithComputerGrid(page, config);
  const projectId = await selectTargetMachine(page, config.projectId);
  return { projectId };
}

/**
 * Picks the lowest-cost model chip available in the Agent picker so nightly
 * staging runs avoid unnecessary spend.
 */
export function selectCheapestModelLabel(labels, preferredModel = '') {
  const cleaned = labels.map(l => l.trim()).filter(Boolean);
  if (preferredModel) {
    const wanted = preferredModel.toLowerCase();
    const exact = cleaned.find(l => l.toLowerCase() === wanted);
    if (exact) return exact;
    const partial = cleaned.find(l => l.toLowerCase().includes(wanted));
    if (partial) return partial;
    throw new Error(
      `WEB_ADE_CHAT_MODEL="${preferredModel}" did not match any available model chip: ${cleaned.join(', ')}`,
    );
  }

  const candidates = cleaned.filter(l => l.toLowerCase() !== 'auto');
  if (candidates.length === 0) return cleaned[0] ?? null;

  const costRank = label => {
    const lower = label.toLowerCase();
    if (/(nano|flash-lite|haiku|mini|flash|small|spark)/.test(lower)) return 0;
    if (/gemini-2\.5-pro/.test(lower)) return 1;
    if (/gpt-5(?!.*pro)/.test(lower)) return 2;
    if (/sonnet/.test(lower)) return 3;
    if (/opus/.test(lower)) return 10;
    return 5;
  };

  return [...candidates].sort((a, b) => costRank(a) - costRank(b) || a.localeCompare(b))[0];
}
