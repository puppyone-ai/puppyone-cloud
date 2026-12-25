# Desktop email sign-in, end to end

A person signs in and signs up to **Rust PuppyOne Desktop** with email through
the Cloud `/login` page, and signs out independently of Web. Nothing between
the two products is simulated:

- **Desktop**: the real Rust `po-workspace` authentication service
  (`core/workspace/src/cloud/auth/` — `Broker`, `Http` adapter, PKCE, loopback
  listener, browser handoff receiver, Supabase token rotation & local logout),
  driven through the feature-gated `cloud-auth-e2e` binary
  (`--features test-support`, never included in release installers).
- **Web**: PuppyOne Web built with the release `Dockerfile` and served on
  `0.0.0.0`, as deployed. A loopback-only dev server hides request-URL rewrites
  that only happen on deployed servers.
- **Browser**: Chromium opens the URL Desktop opens, completes sign-in and
  sign-up, verifies Web/Desktop session isolation, and confirms sign-out.

The check covers three scenarios:

1. **Email sign-in**: Desktop starts sign-in -> Chromium completes `/login` ->
   loopback `/auth/session` answers HTTP 200 -> Desktop reaches `authenticated`
   as that account with a valid refresh-only credential -> Desktop signs out.
2. **Email sign-up** (hermetic mode): Desktop starts sign-up (`?mode=signup`) ->
   Chromium opens directly on "Create your account" -> completes registration ->
   Desktop reaches `authenticated` as the new account -> Desktop signs out.
3. **Session isolation** (hermetic mode): both Web and Desktop sign in within
   the same browser context -> Desktop sign-out leaves Web signed in -> Web
   sign-out leaves Desktop signed in (verified by a live Supabase refresh via
   `Broker::restore()`).

On failure, `results/` holds a screenshot, the page text and a step log;
tokens, state and codes are redacted.

## Where it runs

| Trigger | Web | Desktop |
|---|---|---|
| Cloud PR / push to `qubits` or `main` | paired PuppyOne `web/` | paired branch (`qubits` or `main`) |
| Desktop PR / push to `qubits` or `main` (via `workflow_call`) | paired Cloud branch | the Desktop PR's commit |

Workflows:
- Cloud: [`.github/workflows/desktop-login-e2e.yml`](../../.github/workflows/desktop-login-e2e.yml)
- Desktop: `.github/workflows/desktop-login-e2e.yml` (reusable workflow caller)

It needs no secrets; Supabase is local, auth-only and gets a fresh confirmed
account for each run.

## Run it locally

Requires Docker, the Supabase CLI, Rust (`cargo`), and a Desktop checkout
(`puppyone-ai/puppyone`).

```bash
cd e2e/desktop-login
npm ci && npx playwright install chromium
supabase start --workdir .
eval "$(supabase status --workdir . -o env | grep -E '^(API_URL|ANON_KEY|SERVICE_ROLE_KEY)=')"

# A confirmed account in the local auth server.
E2E_EMAIL=desktop-login@example.test
E2E_PASSWORD="$(openssl rand -base64 24)"
curl -s -X POST "$API_URL/auth/v1/admin/users" \
  -H "apikey: $SERVICE_ROLE_KEY" -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"$E2E_EMAIL\",\"password\":\"$E2E_PASSWORD\",\"email_confirm\":true}"

# The Web as deployed: release image, listening on 0.0.0.0.
SUPABASE_INTERNAL_URL="${API_URL/127.0.0.1/host.docker.internal}"
docker build -t desktop-login-e2e-web \
  --build-arg NEXT_PUBLIC_API_URL=http://localhost:9 \
  --build-arg NEXT_PUBLIC_APP_URL=http://localhost:3490 \
  --build-arg NEXT_PUBLIC_SUPABASE_URL="$API_URL" \
  --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY="$ANON_KEY" \
  --build-arg NEXT_PUBLIC_AUTH_EMAIL_ONLY=true ../../../puppyone/web
docker run -d --name desktop-login-e2e-web \
  --add-host=host.docker.internal:host-gateway \
  -p 127.0.0.1:3490:8080 \
  -e PORT=8080 -e HOSTNAME=0.0.0.0 \
  -e SUPABASE_INTERNAL_URL="$SUPABASE_INTERNAL_URL" \
  desktop-login-e2e-web

DESKTOP_ROOT=../../../puppyone WEB_ORIGIN=http://localhost:3490 \
SUPABASE_URL="$API_URL" SUPABASE_ANON_KEY="$ANON_KEY" \
E2E_EMAIL="$E2E_EMAIL" E2E_PASSWORD="$E2E_PASSWORD" node run.mjs

docker rm -f desktop-login-e2e-web && supabase stop --workdir .
```

You can pre-build the Desktop harness once and point `DESKTOP_AUTH_BIN` at it:

```bash
cargo build --locked -p po-workspace --features test-support --bin cloud-auth-e2e
```

`HEADED=1` shows the browser.

### Against a deployed environment

Set `API_BASE` (for example `https://qubits-api.puppyone.ai/api/v1`) and
`WEB_ORIGIN` (`https://qubits-try.puppyone.ai`) instead of `SUPABASE_URL` /
`SUPABASE_ANON_KEY`, and use a dedicated test account. Desktop then reads its
Supabase configuration from that Cloud API exactly as the app does (sign-in
check only, without creating new accounts).
