// 3.4: Forgot password -> email link -> /auth/confirm -> /reset-password ->
//      new password logs in, old password fails, consumed link fails on replay.
import { test, expect } from '@playwright/test';
import {
  createConfirmedUser,
  extractConfirmLink,
  getConfig,
  randomPassword,
  uniqueEmail,
  waitForEmail,
} from './helpers.mjs';

async function requestResetAndOpenLink(page, request, cfg, email) {
  await page.goto(`${cfg.webOrigin}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByPlaceholder('Your email address').fill(email);
  await page.getByRole('button', { name: 'Continue with email' }).click();
  await page.getByRole('button', { name: 'Reset password' }).click();
  await expect(page.getByRole('heading', { name: 'Reset your password' })).toBeVisible();
  await page.getByRole('button', { name: 'Send Reset Link' }).click();
  await expect(
    page.getByText('Check your email for the password reset link.')
  ).toBeVisible();

  const mail = await waitForEmail(request, cfg.mailUrl, email, {
    subjectIncludes: 'reset',
  });
  const confirmUrl = extractConfirmLink(mail);
  expect(new URL(confirmUrl).pathname).toBe('/auth/confirm');
  expect(new URL(confirmUrl).searchParams.get('type')).toBe('recovery');

  await page.goto(confirmUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForURL(
    (url) => url.origin === cfg.webOrigin && url.pathname === '/reset-password',
    { timeout: 20_000 }
  );
  await expect(page.getByText('Set a new password')).toBeVisible();
  return confirmUrl;
}

test('forgot password resets password, rejects old password, accepts new password, and blocks link replay', async ({
  page,
  request,
}) => {
  const cfg = getConfig();
  if (!cfg.mailUrl) throw new Error('MAIL_URL is required for password reset tests');
  const email = uniqueEmail('reset-pw');
  const oldPassword = randomPassword();
  const newPassword = randomPassword();
  await createConfirmedUser(request, cfg, { email, password: oldPassword });

  const confirmUrl = await requestResetAndOpenLink(page, request, cfg, email);

  // Set new password -> browser lands back on /login.
  await page.getByPlaceholder('At least 6 characters').fill(newPassword);
  await page.getByPlaceholder('Re-enter your password').fill(newPassword);
  await page.getByRole('button', { name: 'Update Password' }).click();
  await page.waitForURL((url) => url.origin === cfg.webOrigin && url.pathname === '/login', {
    timeout: 20_000,
  });

  // Navigate to password step (works whether email is prefilled or on main view).
  const continueWithEmail = page.getByRole('button', { name: 'Continue with email' });
  if (await continueWithEmail.isVisible().catch(() => false)) {
    await page.getByPlaceholder('Your email address').fill(email);
    await continueWithEmail.click();
  }

  // Old password must be rejected.
  await page.getByPlaceholder('Enter your password').fill(oldPassword);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByText('Invalid email or password')).toBeVisible();

  // New password must succeed and reach /home.
  await page.getByPlaceholder('Enter your password').fill(newPassword);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((url) => url.origin === cfg.webOrigin && url.pathname === '/home', {
    timeout: 30_000,
  });

  // Replaying the consumed recovery link must redirect to /login?error=confirmation_failed.
  const replayRes = await request.get(confirmUrl, { maxRedirects: 0 });
  expect([302, 303, 307, 308]).toContain(replayRes.status());
  expect(replayRes.headers()['location']).toContain('/login?error=confirmation_failed');
});

test('password reset lands on /login?reset=success with confirmation banner and prefilled email', async ({
  page,
  request,
}) => {
  const cfg = getConfig();
  if (!cfg.mailUrl) throw new Error('MAIL_URL is required for password reset tests');
  const email = uniqueEmail('reset-banner');
  const oldPassword = randomPassword();
  const newPassword = randomPassword();
  await createConfirmedUser(request, cfg, { email, password: oldPassword });

  await requestResetAndOpenLink(page, request, cfg, email);

  await page.getByPlaceholder('At least 6 characters').fill(newPassword);
  await page.getByPlaceholder('Re-enter your password').fill(newPassword);
  await page.getByRole('button', { name: 'Update Password' }).click();
  await expect(page.getByText('Password Updated')).toBeVisible();

  // After reset completes and transitions to /login, the user should see the
  // confirmation banner and prefilled email (reset-password/page.tsx + login/page.tsx).
  await page.waitForURL((url) => url.origin === cfg.webOrigin && url.pathname === '/login', {
    timeout: 20_000,
  });
  await expect(
    page.getByText('Password updated. Please sign in with your new password.')
  ).toBeVisible();
  await expect(page.locator('input[type="email"]')).toHaveValue(email);
});
