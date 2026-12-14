import { expect } from '@playwright/test';
import crypto from 'node:crypto';

export function getConfig() {
  const webOrigin = new URL(requireEnv('WEB_ORIGIN')).origin;
  const supabaseUrl = new URL(requireEnv('SUPABASE_URL')).origin;
  const supabaseAnonKey = requireEnv('SUPABASE_ANON_KEY');
  const supabaseServiceRoleKey = requireEnv('SUPABASE_SERVICE_ROLE_KEY');
  const mailUrl = process.env.MAIL_URL ? new URL(process.env.MAIL_URL).origin : null;
  const stubApiUrl = process.env.STUB_API_URL ? new URL(process.env.STUB_API_URL).origin : null;

  for (const target of [webOrigin, supabaseUrl, mailUrl, stubApiUrl].filter(Boolean)) {
    const hostname = new URL(target).hostname;
    if (!['127.0.0.1', 'localhost'].includes(hostname)) {
      throw new Error(`Web auth E2E tests must only target loopback hosts, refused: ${target}`);
    }
  }
  return {
    webOrigin,
    supabaseUrl,
    supabaseAnonKey,
    supabaseServiceRoleKey,
    mailUrl,
    stubApiUrl,
  };
}

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

export function uniqueEmail(prefix) {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}@example.test`;
}

export function randomPassword() {
  return `Pw-${crypto.randomBytes(10).toString('hex')}!9`;
}

export async function createConfirmedUser(request, cfg, { email, password, fullName = 'Test User' }) {
  const response = await request.post(`${cfg.supabaseUrl}/auth/v1/admin/users`, {
    headers: {
      apikey: cfg.supabaseServiceRoleKey,
      Authorization: `Bearer ${cfg.supabaseServiceRoleKey}`,
      'Content-Type': 'application/json',
    },
    data: {
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: fullName },
    },
  });
  expect(response.status(), 'createConfirmedUser').toBeLessThan(300);
  return response.json();
}

export async function listEmailsFor(request, mailUrl, recipient) {
  const lower = recipient.toLowerCase();
  const response = await request.get(`${mailUrl}/api/v1/messages`);
  expect(response.status(), 'mailpit list messages').toBe(200);
  const body = await response.json();
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return messages.filter((msg) =>
    Array.isArray(msg.To) && msg.To.some((to) => String(to.Address || '').toLowerCase() === lower)
  );
}

export async function waitForEmail(
  request,
  mailUrl,
  recipient,
  { subjectIncludes = null, excludeIds = new Set(), timeoutMs = 30_000 } = {}
) {
  let matchedId = null;
  await expect
    .poll(
      async () => {
        const matches = await listEmailsFor(request, mailUrl, recipient);
        const found = matches.find((msg) => {
          if (excludeIds.has(msg.ID)) return false;
          if (subjectIncludes && !String(msg.Subject || '').toLowerCase().includes(subjectIncludes.toLowerCase())) {
            return false;
          }
          return true;
        });
        matchedId = found?.ID ?? null;
        return Boolean(matchedId);
      },
      { timeout: timeoutMs, intervals: [250, 500, 1000] }
    )
    .toBe(true);

  const detailRes = await request.get(`${mailUrl}/api/v1/message/${matchedId}`);
  expect(detailRes.status(), 'mailpit message detail').toBe(200);
  const detail = await detailRes.json();
  return {
    id: detail.ID,
    subject: detail.Subject || '',
    html: detail.HTML || '',
    text: detail.Text || '',
  };
}

export function extractOtpCode(emailMessage) {
  const combined = `${emailMessage.text}\n${emailMessage.html}`;
  // Strip HTML tags first so numeric attributes/color codes cannot match.
  const plain = combined.replace(/<[^>]+>/g, ' ');
  const match = plain.match(/\b(\d{6})\b/);
  if (!match) {
    throw new Error(`Could not find a 6-digit OTP code in email subject "${emailMessage.subject}"`);
  }
  return match[1];
}

export function extractConfirmLink(emailMessage) {
  const htmlMatch = emailMessage.html.match(/href="([^"]*\/auth\/confirm[^"]*)"/i);
  if (htmlMatch) {
    return htmlMatch[1].replaceAll('&amp;', '&');
  }
  const textMatch = emailMessage.text.match(/https?:\/\/[^\s"'<>]+\/auth\/confirm[^\s"'<>]*/i);
  if (textMatch) {
    return textMatch[0];
  }
  throw new Error(`Could not find an /auth/confirm link in email subject "${emailMessage.subject}"`);
}

export async function dismissWelcomeModalIfPresent(page) {
  const skip = page.getByRole('button', { name: 'Skip', exact: true });
  try {
    await skip.waitFor({ state: 'visible', timeout: 2_500 });
    await skip.click();
  } catch {
    // Modal already dismissed or not shown.
  }
}

export function accountTrigger(page) {
  return page
    .locator('.ade-account-footer-btn')
    .or(page.getByRole('button', { name: 'Account', exact: true }));
}

export async function signOutViaUi(page, webOrigin) {
  await dismissWelcomeModalIfPresent(page);
  const accountBtn = accountTrigger(page);
  await expect(accountBtn).toBeVisible({ timeout: 20_000 });
  await accountBtn.click();
  const signOutBtn = page
    .getByRole('menuitem', { name: 'Sign out', exact: true })
    .or(page.getByRole('button', { name: 'Sign out', exact: true }));
  await expect(signOutBtn).toBeVisible({ timeout: 10_000 });
  await signOutBtn.click();
  await page.waitForURL((url) => url.origin === webOrigin && url.pathname === '/login', {
    timeout: 20_000,
  });
}

export async function assertProtectedRouteRedirectsToLogin(page, webOrigin) {
  await page.goto(`${webOrigin}/home`, { waitUntil: 'domcontentloaded' });
  await page.waitForURL((url) => url.origin === webOrigin && url.pathname === '/login', {
    timeout: 20_000,
  });
}

export async function readBrowserSupabaseSession(context) {
  const cookies = await context.cookies();
  const authCookies = cookies
    .filter((c) => c.name.includes('-auth-token'))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (authCookies.length === 0) return null;
  let combined = authCookies.map((c) => c.value).join('');
  try {
    combined = decodeURIComponent(combined);
  } catch {
    // already decoded
  }
  if (combined.startsWith('base64-')) {
    combined = Buffer.from(combined.slice('base64-'.length), 'base64url').toString('utf8');
  }
  return JSON.parse(combined);
}

export function decodeJwtPayload(jwt) {
  const parts = String(jwt || '').split('.');
  if (parts.length !== 3) throw new Error('Invalid JWT format');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}
