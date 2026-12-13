// 3.1: Email-code signup -> auto sign-in into /home -> sign-out.
import { test, expect } from '@playwright/test';
import {
  assertProtectedRouteRedirectsToLogin,
  dismissWelcomeModalIfPresent,
  extractOtpCode,
  getConfig,
  signOutViaUi,
  uniqueEmail,
  waitForEmail,
} from './helpers.mjs';

test('email verification code signup signs in automatically and signs out cleanly', async ({
  page,
  request,
}) => {
  const cfg = getConfig();
  if (!cfg.mailUrl) throw new Error('MAIL_URL is required for OTP signup tests');
  const email = uniqueEmail('signup-code');

  await page.goto(`${cfg.webOrigin}/login`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Sign in to puppyone' })).toBeVisible();

  await page.getByRole('button', { name: 'Sign up', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();

  await page.getByPlaceholder('Your name').fill('Code Signup User');
  await page.getByPlaceholder('Your email address').fill(email);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();

  await page.getByRole('button', { name: 'Continue with email code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  await expect(page.getByText(email)).toBeVisible();

  const mail = await waitForEmail(request, cfg.mailUrl, email);
  const code = extractOtpCode(mail);

  await page.getByPlaceholder('123456').fill(code);
  await page.waitForURL((url) => url.origin === cfg.webOrigin && url.pathname === '/home', {
    timeout: 30_000,
  });

  await dismissWelcomeModalIfPresent(page);
  await page.getByRole('button', { name: 'Account', exact: true }).click();
  await expect(page.getByText(email)).toBeVisible();
  await page.keyboard.press('Escape');

  await signOutViaUi(page, cfg.webOrigin);
  await assertProtectedRouteRedirectsToLogin(page, cfg.webOrigin);
});
