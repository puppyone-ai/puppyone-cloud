// 3.3: Password sign-in, email-code sign-in, and non-enumerating wrong-password errors.
import { test, expect } from '@playwright/test';
import {
  createConfirmedUser,
  dismissWelcomeModalIfPresent,
  extractOtpCode,
  getConfig,
  listEmailsFor,
  randomPassword,
  signOutViaUi,
  uniqueEmail,
  waitForEmail,
} from './helpers.mjs';

test('password sign-in and email-code sign-in succeed for a confirmed user', async ({
  page,
  request,
}) => {
  const cfg = getConfig();
  if (!cfg.mailUrl) throw new Error('MAIL_URL is required for OTP sign-in tests');
  const email = uniqueEmail('signin');
  const password = randomPassword();
  await createConfirmedUser(request, cfg, { email, password, fullName: 'Existing User' });

  // 1. Password sign-in.
  await page.goto(`${cfg.webOrigin}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByPlaceholder('Your email address').fill(email);
  await page.getByRole('button', { name: 'Continue with email' }).click();
  await page.getByPlaceholder('Enter your password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((url) => url.origin === cfg.webOrigin && url.pathname === '/home', {
    timeout: 30_000,
  });
  await dismissWelcomeModalIfPresent(page);
  await signOutViaUi(page, cfg.webOrigin);

  // 2. Email-code sign-in.
  await page.getByPlaceholder('Your email address').fill(email);
  await page.getByRole('button', { name: 'Continue with email' }).click();
  await page.getByRole('button', { name: 'Email sign-in code' }).click();
  await expect(
    page.getByText(`If ${email} has an account, a 6-digit code is on its way.`)
  ).toBeVisible();

  const mail = await waitForEmail(request, cfg.mailUrl, email);
  const code = extractOtpCode(mail);
  await page.getByPlaceholder('123456').fill(code);
  await page.waitForURL((url) => url.origin === cfg.webOrigin && url.pathname === '/home', {
    timeout: 30_000,
  });
});

test('wrong password does not disclose whether an email is registered', async ({
  page,
  request,
}) => {
  const cfg = getConfig();
  if (!cfg.mailUrl) throw new Error('MAIL_URL is required for OTP non-enumeration check');
  const registeredEmail = uniqueEmail('registered');
  const unregisteredEmail = uniqueEmail('unregistered');
  const password = randomPassword();
  await createConfirmedUser(request, cfg, { email: registeredEmail, password });

  // Attempt sign-in with wrong password on an existing account.
  await page.goto(`${cfg.webOrigin}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByPlaceholder('Your email address').fill(registeredEmail);
  await page.getByRole('button', { name: 'Continue with email' }).click();
  await page.getByPlaceholder('Enter your password').fill('WrongPassword-999!');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  const registeredError = page.getByText('Invalid email or password');
  await expect(registeredError).toBeVisible();

  // Attempt sign-in with an unregistered email: must produce the exact same generic message.
  await page.getByRole('button', { name: 'Change email' }).click();
  await page.getByPlaceholder('Your email address').fill(unregisteredEmail);
  await page.getByRole('button', { name: 'Continue with email' }).click();
  await page.getByPlaceholder('Enter your password').fill('WrongPassword-999!');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByText('Invalid email or password')).toBeVisible();
  await expect(page.getByText(/not found|no account|unregistered|does not exist/i)).toHaveCount(0);

  // Email sign-in code for an unregistered address answers identically without creating or emailing an account.
  await page.getByRole('button', { name: 'Email sign-in code' }).click();
  await expect(
    page.getByText(`If ${unregisteredEmail} has an account, a 6-digit code is on its way.`)
  ).toBeVisible();
  const sent = await listEmailsFor(request, cfg.mailUrl, unregisteredEmail);
  expect(sent).toHaveLength(0);
});
