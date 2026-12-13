#!/usr/bin/env node
// Minimal JWT-verifying backend API for Web Auth E2E tests (`e2e/auth/`).
// Validates every Bearer JWT live against the local Supabase `/auth/v1/user`
// endpoint so token expiry, revocation, `/auth/initialize`, `/home`, and
// `/invite/{token}` acceptance run against real tokens without a full Postgres/
// MinIO/PostgREST application stack.

import http from 'node:http';
import crypto from 'node:crypto';

const supabaseUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || '';
const host = process.env.STUB_API_HOST || '127.0.0.1';
const port = Number(process.env.STUB_API_PORT || 3499);

if (!supabaseUrl || !supabaseAnonKey) {
  console.error('stub-api requires SUPABASE_URL and SUPABASE_ANON_KEY');
  process.exit(2);
}

const invitations = new Map();
const userOrgs = new Map();
const initializedUsers = new Set();
const authEvents = [];

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

async function authenticate(req) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) return null;
  try {
    const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${token}`,
      },
      cache: 'no-store',
    });
    if (!response.ok) return null;
    const user = await response.json();
    if (!user?.id) return null;
    return { user, token };
  } catch {
    return null;
  }
}

function ensurePersonalOrg(user) {
  let orgs = userOrgs.get(user.id);
  if (!orgs) {
    orgs = [
      {
        kind: 'space',
        id: `org-personal-${user.id.slice(0, 8)}`,
        name: 'Personal Space',
        slug: `personal-${user.id.slice(0, 8)}`,
        type: 'personal',
        plan: 'free',
        seat_limit: 5,
        created_at: new Date().toISOString(),
        member_count: 1,
      },
    ];
    userOrgs.set(user.id, orgs);
  }
  return orgs;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${host}:${port}`);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = (req.method || 'GET').toUpperCase();

  if (method === 'GET' && pathname === '/health') {
    return sendJson(res, 200, { ok: true });
  }

  // Test-harness control endpoints (loopback only).
  if (method === 'POST' && pathname === '/__test/invitations') {
    const body = await readJsonBody(req);
    const token = String(body.token || crypto.randomBytes(12).toString('hex'));
    const record = {
      token,
      org_id: String(body.org_id || `org-invite-${crypto.randomBytes(4).toString('hex')}`),
      org_name: String(body.org_name || 'Invited Workspace'),
      org_slug: String(body.org_slug || 'invited-workspace'),
      role: String(body.role || 'member'),
      email: body.email ? String(body.email).toLowerCase() : null,
      accepted_by: [],
    };
    invitations.set(token, record);
    return sendJson(res, 200, { ok: true, invitation: record });
  }

  if (method === 'GET' && pathname === '/__test/state') {
    return sendJson(res, 200, {
      initialized_users: [...initializedUsers],
      invitations: Object.fromEntries(invitations),
      organizations: Object.fromEntries(userOrgs),
      auth_events: authEvents.slice(-50),
    });
  }

  // Public auth discovery endpoint.
  if (method === 'GET' && pathname === '/api/v1/auth/methods') {
    return sendJson(res, 200, {
      code: 0,
      message: 'ok',
      data: { providers: ['email'] },
    });
  }

  // All remaining /api/v1/* endpoints require a live, unexpired Supabase JWT.
  if (pathname.startsWith('/api/v1/')) {
    const auth = await authenticate(req);
    if (!auth) {
      authEvents.push({ at: new Date().toISOString(), path: pathname, status: 401 });
      return sendJson(res, 401, {
        code: 401,
        message: 'Invalid or expired access token',
        data: null,
      });
    }
    const { user } = auth;
    authEvents.push({ at: new Date().toISOString(), path: pathname, status: 200, user_id: user.id });

    if (method === 'POST' && pathname === '/api/v1/auth/initialize') {
      const orgs = ensurePersonalOrg(user);
      initializedUsers.add(user.id);
      return sendJson(res, 200, {
        code: 0,
        message: 'ok',
        data: { initialized: true, org_id: orgs[0].id },
      });
    }

    if (method === 'GET' && pathname === '/api/v1/organizations') {
      const orgs = ensurePersonalOrg(user);
      return sendJson(res, 200, { code: 0, message: 'ok', data: orgs });
    }

    const inviteMatch = pathname.match(/^\/api\/v1\/organizations\/invitations\/([^/]+)\/accept$/);
    if (method === 'POST' && inviteMatch) {
      const token = decodeURIComponent(inviteMatch[1]);
      const invite = invitations.get(token);
      if (!invite) {
        return sendJson(res, 404, {
          code: 404,
          message: 'Invitation not found or expired',
          data: null,
        });
      }
      if (invite.email && (user.email || '').toLowerCase() !== invite.email) {
        return sendJson(res, 403, {
          code: 403,
          message: 'This invitation was issued to a different email address',
          data: null,
        });
      }
      const orgs = ensurePersonalOrg(user);
      if (!orgs.some((o) => o.id === invite.org_id)) {
        orgs.push({
          kind: 'space',
          id: invite.org_id,
          name: invite.org_name,
          slug: invite.org_slug,
          type: 'team',
          plan: 'free',
          seat_limit: 20,
          created_at: new Date().toISOString(),
          member_count: 2,
        });
      }
      if (!invite.accepted_by.includes(user.id)) {
        invite.accepted_by.push(user.id);
      }
      return sendJson(res, 200, {
        code: 0,
        message: 'ok',
        data: {
          member_id: `member-${user.id.slice(0, 8)}`,
          org_id: invite.org_id,
          org_name: invite.org_name,
          org_slug: invite.org_slug,
          role: invite.role,
        },
      });
    }

    const entitlementsMatch = pathname.match(/^\/api\/v1\/organizations\/([^/]+)\/entitlements$/);
    if (method === 'GET' && entitlementsMatch) {
      return sendJson(res, 200, {
        code: 0,
        message: 'ok',
        data: {
          org_id: entitlementsMatch[1],
          plan_id: 'free',
          status: 'active',
          source: 'default',
          entitlements: { features: {}, limits: {}, allow: {} },
        },
      });
    }

    if (
      method === 'GET' &&
      (pathname === '/api/v1/projects' || /^\/api\/v1\/organizations\/[^/]+\/projects$/.test(pathname))
    ) {
      return sendJson(res, 200, { code: 0, message: 'ok', data: [] });
    }

    return sendJson(res, 200, { code: 0, message: 'ok', data: {} });
  }

  return sendJson(res, 404, { code: 404, message: 'Not found', data: null });
});

server.listen(port, host, () => {
  console.log(`Web auth stub API listening on http://${host}:${port}`);
});
