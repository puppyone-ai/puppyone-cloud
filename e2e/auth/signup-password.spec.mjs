// 3.2: Password signup -> email confirmation -> can sign in with password.
//
// Note on product architecture: signup confirmation in `/login` migrated from
// `/auth/confirm?type=signup` links to 6-digit OTP codes (`frontend/app/auth/confirm/route.ts`
// explicitly redirects `type=signup` to `/login?error=signup_link_deprecated`).
// This spec verifies BOTH:
//   1. Real password signup -> unconfirmed login blocked -> email OTP confirmation
//      from local Supabase Mailpit -> sign out -> password sign-in succeeds.
//   2. Legacy `/auth/confirm?token_hash=...&type=signup` links redirect cleanly
//      to `/login?error=signup_link_deprecated` with actionable feedback.
import { test, expect } from '@playwright/test';
import {
  assertProtectedRouteRedirectsToLogin,
  dismissWelcomeModalIfPresent,
  extractOtpCode,
  getConfig,
  randomPassword,
  signOutViaUi,
  uniqueEmail,
  waitForEmail,
} from './helpers.mjs';

test('password signup requires email confirmation before password sign-in succeeds', async ({
  browser,
  page,
  request,
}) => {
  const cfg = getConfig();
  if (!cfg.mailUrl) throw new Error('MAIL_URL is required for password signup tests');
  const email = uniqueEmail('signup-pw');
  const password = randomPassword();

  await page.goto(`${cfg.webOrigin}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Sign up', exact: true }).click();
  await page.getByPlaceholder('Your name').fill('Password Signup User');
  await page.getByPlaceholder('Your email address').fill(email);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();

  await page.getByPlaceholder('Create a password').fill(password);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();

  // Before confirmation, signing in with the password must fail and prompt verification.
  const unconfirmedContext = await browser.newContext();
  const unconfirmedPage = await unconfirmedContext.newPage();
  try {
    await unconfirmedPage.goto(`${cfg.webOrigin}/login`, { waitUntil: 'domcontentloaded' });
    await unconfirmedPage.getByPlaceholder('Your email address').fill(email);
    await unconfirmedPage.getByRole('button', { name: 'Continue with email' }).click();
    await unconfirmedPage.getByPlaceholder('Enter your password').fill(password);
    await unconfirmedPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(unconfirmedPage.getByText(/email not confirmed/i)).toBeVisible();
    await expect(unconfirmedPage.getByRole('button', { name: 'Verify your email' })).toBeVisible();
  } finally {
    await unconfirmedContext.close();
  }

  // Confirm using the 6-digit verification code from the local Supabase mailbox.
  const mail = await waitForEmail(request, cfg.mailUrl, email);
  const code = extractOtpCode(mail);
  await page.getByPlaceholder('123456').fill(code);

  await page.waitForURL((url) => url.origin === cfg.webOrigin && url.pathname === '/home', {
    timeout: 30_000,
  });
  await dismissWelcomeModalIfPresent(page);
  await signOutViaUi(page, cfg.webOrigin);
  await assertProtectedRouteRedirectsToLogin(page, cfg.webOrigin);

  // After confirmation + sign-out, password sign-in succeeds cleanly.
  await page.getByPlaceholder('Your email address').fill(email);
  await page.getByRole('button', { name: 'Continue with email' }).click();
  await page.getByPlaceholder('Enter your password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  await page.waitForURL((url) => url.origin === cfg.webOrigin && url.pathname === '/home', {
    timeout: 30_000,
  });
});

test('legacy /auth/confirm?type=signup link redirects cleanly to deprecated-link guidance', async ({
  page,
}) => {
  const cfg = getConfig();
  await page.goto(
    `${cfg.webOrigin}/auth/confirm?token_hash=legacy-signup-token&type=signup`,
    { waitUntil: 'domcontentloaded' }
  );
  await page.waitForURL((url) => url.origin === cfg.webOrigin && url.pathname === '/login', {
    timeout: 20_000,
  });
  await expect(
    page.getByText(
      'Email verification now uses a 6-digit code. Please sign in (or create your account) to receive a fresh code.'
    )
  ).toBeVisible();
});
