# Web authentication end-to-end tests

Browser-level end-to-end tests covering Cloud Web sign-up, sign-in, password
reset, invitation deep-links, and session expiry against a real local Supabase
instance and the real Next.js frontend. No external network or real email
provider is used: OTP codes and recovery links are read from local Supabase's
built-in Mailpit/Inbucket inbox.

## Specs

| File | Coverage |
|---|---|
| `signup-code.spec.mjs` | 3.1: Email-code signup -> auto sign-in -> sign-out |
| `signup-password.spec.mjs` | 3.2: Password signup -> unconfirmed login blocked -> email OTP confirmation -> password sign-in; legacy `/auth/confirm?type=signup` deprecation redirect |
| `sign-in.spec.mjs` | 3.3: Password sign-in, email-code sign-in, non-enumerating errors for wrong password and unknown email |
| `reset-password.spec.mjs` | 3.4: Forgot password -> Mailpit recovery link -> `/auth/confirm` -> `/reset-password` -> new password works, old password fails, replayed link fails |
| `invite-and-deeplinks.spec.mjs` | 3.5: `?mode=signup` deep-link; invited sign-in and invited sign-up return to `/invite/{token}` and join the space |
| `session-expiry.spec.mjs` | 3.6: Short-lived JWT (`jwt_expiry = 5s`) auto-renews when refresh token is valid, and cleanly redirects to `/login` when session is revoked and expired |
| `MANUAL-CHECKLIST.md` | 3.10: Pre-release manual checklist for Google & GitHub OAuth |

## Where it runs

Workflow: [`.github/workflows/web-auth-e2e.yml`](../../.github/workflows/web-auth-e2e.yml)
- Pull requests into `qubits` or `main` touching auth routes/features/tests
- Every push to `qubits` or `main`
- Manual dispatch (`workflow_dispatch`)

## Run locally

Requires Docker, Supabase CLI, and Playwright Chromium (`cd e2e && npm ci && npx playwright install chromium`).

### Standard flows (3.1–3.5)

```bash
supabase start --workdir e2e/auth
docker restart supabase_auth_web-auth-e2e
eval "$(supabase status --workdir e2e/auth -o env | grep -E '^(API_URL|ANON_KEY|SERVICE_ROLE_KEY|MAILPIT_URL|INBUCKET_URL)=')"
MAIL_URL="${MAILPIT_URL:-$INBUCKET_URL}"

SUPABASE_URL="$API_URL" SUPABASE_ANON_KEY="$ANON_KEY" STUB_API_PORT=3499 node e2e/auth/stub-api.mjs &
STUB_PID=$!

# Start the frontend against the local Supabase & stub API on port 3491
cd frontend
NEXT_PUBLIC_API_URL=http://127.0.0.1:3499 \
API_INTERNAL_URL=http://127.0.0.1:3499 \
NEXT_PUBLIC_APP_URL=http://localhost:3491 \
NEXT_PUBLIC_SUPABASE_URL="$API_URL" \
NEXT_PUBLIC_SUPABASE_ANON_KEY="$ANON_KEY" \
NEXT_PUBLIC_AUTH_EMAIL_ONLY=true \
PUPPYONE_LOCAL_BUILD=1 PUPPYONE_NEXT_DIST_DIR=.next-web-auth \
npm run build
cp -r public .next-web-auth/standalone/public
cp -r .next-web-auth/static .next-web-auth/standalone/.next-web-auth/static
HOSTNAME=0.0.0.0 PORT=3491 \
API_INTERNAL_URL=http://127.0.0.1:3499 \
NEXT_PUBLIC_APP_URL=http://localhost:3491 \
NEXT_PUBLIC_SUPABASE_URL="$API_URL" \
NEXT_PUBLIC_SUPABASE_ANON_KEY="$ANON_KEY" \
node .next-web-auth/standalone/server.js &
WEB_PID=$!
cd ..

WEB_ORIGIN=http://localhost:3491 \
SUPABASE_URL="$API_URL" SUPABASE_ANON_KEY="$ANON_KEY" \
SUPABASE_SERVICE_ROLE_KEY="$SERVICE_ROLE_KEY" \
MAIL_URL="$MAIL_URL" STUB_API_URL=http://127.0.0.1:3499 \
npx --prefix e2e playwright test -c e2e/auth/playwright.config.mjs \
  signup-code.spec.mjs signup-password.spec.mjs sign-in.spec.mjs reset-password.spec.mjs invite-and-deeplinks.spec.mjs

kill "$WEB_PID" "$STUB_PID"
supabase stop --workdir e2e/auth
```

### Session expiry (3.6, short JWT)

Use `e2e/auth/short-jwt` (`jwt_expiry = 5`) and run `session-expiry.spec.mjs` against port `3492` with `SHORT_JWT_EXPIRY_SECONDS=5`.
