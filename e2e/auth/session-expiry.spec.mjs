// 3.6: Session expiry against a real local Supabase configured with short
//      `jwt_expiry` (5 seconds):
//        A) After access JWT expires while refresh token is still valid, an
//           authenticated action/reload automatically renews the JWT and keeps
//           the user signed in.
//        B) When the session has also been revoked server-side and the JWT
//           expires, the next authenticated operation cleanly redirects to /login.
import { test, expect } from '@playwright/test';
import {
  createConfirmedUser,
  decodeJwtPayload,
  dismissWelcomeModalIfPresent,
  getConfig,
  randomPassword,
  readBrowserSupabaseSession,
  uniqueEmail,
} from './helpers.mjs';

const jwtExpirySeconds = Number(process.env.SHORT_JWT_EXPIRY_SECONDS || 5);

test('expired short-lived JWT automatically renews when refresh token is valid', async ({
  context,
  page,
  request,
}) => {
  const cfg = getConfig();
  const email = uniqueEmail('expiry-renew');
  const password = randomPassword();
  await createConfirmedUser(request, cfg, { email, password });

  await page.goto(`${cfg.webOrigin}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByPlaceholder('Your email address').fill(email);
  await page.getByRole('button', { name: 'Continue with email' }).click();
  await page.getByPlaceholder('Enter your password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((url) => url.origin === cfg.webOrigin && url.pathname === '/home', {
    timeout: 30_000,
  });
  await dismissWelcomeModalIfPresent(page);

  const initialSession = await readBrowserSupabaseSession(context);
  expect(initialSession?.access_token).toBeTruthy();
  const initialClaims = decodeJwtPayload(initialSession.access_token);
  const initialLifetime = initialClaims.exp - initialClaims.iat;
  expect(initialLifetime).toBeLessThanOrEqual(jwtExpirySeconds + 5);

  // Wait until the initial JWT has genuinely expired (real GoTrue exp clock).
  const waitMs = Math.max((initialClaims.exp * 1000 - Date.now()) + 1500, (jwtExpirySeconds + 1) * 1000);
  await page.waitForTimeout(waitMs);

  // Confirm the original access token is now rejected by local Supabase (401/403 bad_jwt).
  const expiredCheck = await request.get(`${cfg.supabaseUrl}/auth/v1/user`, {
    headers: {
      apikey: cfg.supabaseAnonKey,
      Authorization: `Bearer ${initialSession.access_token}`,
    },
  });
  expect([401, 403]).toContain(expiredCheck.status());
  expect(await expiredCheck.text()).toMatch(/expired|bad_jwt/i);

  // Reloading /home must silently renew via refresh token instead of bouncing to /login.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(new RegExp(`^${cfg.webOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/home`));
  await expect(page.getByRole('button', { name: 'Account', exact: true })).toBeVisible();

  await expect
    .poll(async () => {
      const current = await readBrowserSupabaseSession(context);
      if (!current?.access_token) return 0;
      return decodeJwtPayload(current.access_token).exp;
    })
    .toBeGreaterThan(initialClaims.exp);
});

test('revoked and expired session cleanly redirects to /login on next navigation', async ({
  context,
  page,
  request,
}) => {
  const cfg = getConfig();
  const email = uniqueEmail('expiry-revoked');
  const password = randomPassword();
  await createConfirmedUser(request, cfg, { email, password });

  await page.goto(`${cfg.webOrigin}/login`, { waitUntil: 'domcontentloaded' });
  await page.getByPlaceholder('Your email address').fill(email);
  await page.getByRole('button', { name: 'Continue with email' }).click();
  await page.getByPlaceholder('Enter your password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((url) => url.origin === cfg.webOrigin && url.pathname === '/home', {
    timeout: 30_000,
  });
  await dismissWelcomeModalIfPresent(page);

  const initialSession = await readBrowserSupabaseSession(context);
  expect(initialSession?.access_token).toBeTruthy();
  const initialClaims = decodeJwtPayload(initialSession.access_token);

  // Revoke the session server-side in Supabase (simulating revoked/expired refresh token).
  const logoutRes = await request.post(`${cfg.supabaseUrl}/auth/v1/logout?scope=global`, {
    headers: {
      apikey: cfg.supabaseAnonKey,
      Authorization: `Bearer ${initialSession.access_token}`,
    },
  });
  expect(logoutRes.status()).toBe(204);

  // Wait until the short-lived access JWT has also expired.
  const waitMs = Math.max((initialClaims.exp * 1000 - Date.now()) + 1500, (jwtExpirySeconds + 1) * 1000);
  await page.waitForTimeout(waitMs);

  // Next protected route navigation must cleanly return the user to /login.
  await page.goto(`${cfg.webOrigin}/home`, { waitUntil: 'domcontentloaded' });
  await page.waitForURL((url) => url.origin === cfg.webOrigin && url.pathname === '/login', {
    timeout: 20_000,
  });
  await expect(page.getByRole('heading', { name: 'Sign in to puppyone' })).toBeVisible();
});
