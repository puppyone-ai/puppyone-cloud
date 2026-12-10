// 3.5: Invite flow (sign-in AND sign-up return to /invite/{token} and join the
//      space) and ?mode=signup deep-link directly opening sign-up.
import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import {
  createConfirmedUser,
  extractOtpCode,
  getConfig,
  randomPassword,
  uniqueEmail,
  waitForEmail,
} from './helpers.mjs';

test('?mode=signup opens the account creation screen directly', async ({ page }) => {
  const cfg = getConfig();
  await page.goto(`${cfg.webOrigin}/login?mode=signup`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
  await expect(page.getByPlaceholder('Your name')).toBeVisible();
  await expect(page.getByPlaceholder('Your email address')).toBeVisible();
});

test('invited sign-in returns to /invite/{token}, joins the space, and lands on /home', async ({
  page,
  request,
}) => {
  const cfg = getConfig();
  if (!cfg.stubApiUrl) throw new Error('STUB_API_URL is required for invite acceptance E2E tests');
  const email = uniqueEmail('invite-signin');
  const password = randomPassword();
  const user = await createConfirmedUser(request, cfg, { email, password });

  const token = `inv-signin-${crypto.randomBytes(6).toString('hex')}`;
  const orgName = 'Acme Research Space';
  const seed = await request.post(`${cfg.stubApiUrl}/__test/invitations`, {
    data: { token, org_id: 'org-acme-signin', org_name: orgName, org_slug: 'acme-signin', email },
  });
  expect(seed.status()).toBe(200);

  // Visit invite link while signed out -> bounced to /login?redirect=/invite/{token}.
  await page.goto(`${cfg.webOrigin}/invite/${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForURL(
    (url) =>
      url.origin === cfg.webOrigin &&
      url.pathname === '/login' &&
      url.searchParams.get('redirect') === `/invite/${token}`,
    { timeout: 20_000 }
  );

  // Sign in -> returns to /invite/{token} -> joins space -> redirects to /home.
  await page.getByPlaceholder('Your email address').fill(email);
  await page.getByRole('button', { name: 'Continue with email' }).click();
  await page.getByPlaceholder('Enter your password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  await expect(page.getByText(orgName)).toBeVisible({ timeout: 25_000 });
  await page.waitForURL((url) => url.origin === cfg.webOrigin && url.pathname === '/home', {
    timeout: 25_000,
  });

  const stateRes = await request.get(`${cfg.stubApiUrl}/__test/state`);
  const state = await stateRes.json();
  expect(state.invitations[token].accepted_by).toContain(user.id);
});

test('invited sign-up returns to /invite/{token}, joins the space, and lands on /home', async ({
  page,
  request,
}) => {
  const cfg = getConfig();
  if (!cfg.stubApiUrl || !cfg.mailUrl) {
    throw new Error('STUB_API_URL and MAIL_URL are required for invited signup E2E tests');
  }
  const email = uniqueEmail('invite-signup');
  const token = `inv-signup-${crypto.randomBytes(6).toString('hex')}`;
  const orgName = 'Beta Launch Space';
  const seed = await request.post(`${cfg.stubApiUrl}/__test/invitations`, {
    data: { token, org_id: 'org-beta-signup', org_name: orgName, org_slug: 'beta-signup', email },
  });
  expect(seed.status()).toBe(200);

  await page.goto(`${cfg.webOrigin}/invite/${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForURL(
    (url) =>
      url.origin === cfg.webOrigin &&
      url.pathname === '/login' &&
      url.searchParams.get('redirect') === `/invite/${token}`,
    { timeout: 20_000 }
  );

  await page.getByRole('button', { name: 'Sign up', exact: true }).click();
  await page.getByPlaceholder('Your name').fill('Invited Newcomer');
  await page.getByPlaceholder('Your email address').fill(email);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: 'Continue with email code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();

  const mail = await waitForEmail(request, cfg.mailUrl, email);
  const code = extractOtpCode(mail);
  await page.getByPlaceholder('123456').fill(code);

  await expect(page.getByText(orgName)).toBeVisible({ timeout: 25_000 });
  await page.waitForURL((url) => url.origin === cfg.webOrigin && url.pathname === '/home', {
    timeout: 25_000,
  });

  const stateRes = await request.get(`${cfg.stubApiUrl}/__test/state`);
  const state = await stateRes.json();
  expect(state.invitations[token].accepted_by.length).toBe(1);
});
