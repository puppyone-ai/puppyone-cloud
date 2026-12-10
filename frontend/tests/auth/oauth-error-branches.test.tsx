import { StrictMode } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  web: vi.fn(),
  desktop: vi.fn(),
  server: vi.fn(),
  exchange: vi.fn(),
  setCookie: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  oauth: vi.fn(),
}));

vi.mock('@supabase/ssr', () => ({
  createBrowserClient: mocks.web,
  createServerClient: mocks.server,
}));
vi.mock('@supabase/supabase-js', () => ({
  createClient: mocks.desktop,
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({ getAll: () => [], set: mocks.setCookie }),
}));
vi.mock('@/lib/server-env', () => ({
  getRequestOrigin: () => 'https://web.example.test',
  getServerSupabaseUrl: () => 'https://auth.example.test',
  getPublicSupabaseUrl: () => 'https://auth.example.test',
  getSupabaseAnonKey: () => 'public-key',
  getServerApiBaseUrl: () => 'https://api.example.test',
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/login',
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock('@/components/loading', () => ({
  PulseGrid: () => <span>Loading</span>,
  Dots: () => <span>Loading</span>,
}));

import { GET as authCallbackGet } from '@/app/auth/callback/route';
import LoginPage from '@/app/login/page';
import { SupabaseAuthProvider } from '@/contexts/SupabaseAuthProvider';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://auth.example.test');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'public-key');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000');
  vi.stubEnv('NEXT_PUBLIC_AUTH_EMAIL_ONLY', 'false');

  mocks.server.mockReturnValue({ auth: { exchangeCodeForSession: mocks.exchange } });

  const auth = {
    getSession: vi.fn(async () => ({ data: { session: null }, error: null })),
    onAuthStateChange: vi.fn(() => ({
      data: { subscription: { unsubscribe: vi.fn() } },
    })),
    signInWithOAuth: mocks.oauth,
  };
  mocks.web.mockReturnValue({ auth });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.endsWith('/auth/methods')) {
        return Response.json({ data: { providers: ['email', 'google', 'github'] } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('OAuth cancel & error branches (/auth/callback)', () => {
  it('redirects Web OAuth cancellation (access_denied) to /login?error=auth_cancelled and preserves next', async () => {
    const response = await authCallbackGet(
      new Request(
        'https://web.example.test/auth/callback?error=access_denied&error_description=User+cancelled&next=%2Finvite%2Fteam-1'
      )
    );

    const location = new URL(response.headers.get('location')!);
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('error')).toBe('auth_cancelled');
    expect(location.searchParams.get('redirect')).toBe('/invite/team-1');
    expect(location.search).not.toContain('User+cancelled');
    expect(mocks.server).not.toHaveBeenCalled();
    expect(mocks.exchange).not.toHaveBeenCalled();
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('redirects non-cancellation provider errors and missing code to /login?error=auth_callback_failed', async () => {
    const providerError = await authCallbackGet(
      new Request(
        'https://web.example.test/auth/callback?error=server_error&error_description=internal_secret&next=%2Finvite%2Fteam-1'
      )
    );
    const providerLocation = new URL(providerError.headers.get('location')!);
    expect(providerLocation.pathname).toBe('/login');
    expect(providerLocation.searchParams.get('error')).toBe('auth_callback_failed');
    expect(providerLocation.searchParams.get('redirect')).toBe('/invite/team-1');
    expect(providerLocation.search).not.toContain('internal_secret');

    const missingCode = await authCallbackGet(
      new Request('https://web.example.test/auth/callback?next=%2Fhome')
    );
    const missingLocation = new URL(missingCode.headers.get('location')!);
    expect(missingLocation.pathname).toBe('/login');
    expect(missingLocation.searchParams.get('error')).toBe('auth_callback_failed');
    expect(mocks.exchange).not.toHaveBeenCalled();
  });

  it('redirects to /login?error=auth_callback_failed when code exchange fails', async () => {
    mocks.exchange.mockResolvedValueOnce({
      data: { session: null },
      error: new Error('invalid grant'),
    });

    const response = await authCallbackGet(
      new Request('https://web.example.test/auth/callback?code=bad-code&next=%2Finvite%2Fteam-1')
    );

    const location = new URL(response.headers.get('location')!);
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('error')).toBe('auth_callback_failed');
    expect(location.searchParams.get('redirect')).toBe('/invite/team-1');
    expect(mocks.exchange).toHaveBeenCalledExactlyOnceWith('bad-code');
  });
});

describe('OAuth cancel & error UI (/login)', () => {
  it('displays cancellation banner and cleans ?error while keeping ?redirect', async () => {
    window.history.replaceState({}, '', '/login?error=auth_cancelled&redirect=%2Finvite%2Fteam-1');

    render(
      <StrictMode>
        <SupabaseAuthProvider>
          <LoginPage />
        </SupabaseAuthProvider>
      </StrictMode>
    );

    expect(await screen.findByText('Sign-in was cancelled. You can try again.')).toBeTruthy();
    await waitFor(() => expect(window.location.search).toBe('?redirect=%2Finvite%2Fteam-1'));
  });

  it('does not auto-trigger OAuth redirect loop when both ?provider= and ?error= are present', async () => {
    window.history.replaceState({}, '', '/login?provider=google&error=auth_cancelled');

    render(
      <StrictMode>
        <SupabaseAuthProvider>
          <LoginPage />
        </SupabaseAuthProvider>
      </StrictMode>
    );

    expect(await screen.findByText('Sign-in was cancelled. You can try again.')).toBeTruthy();
    await screen.findByRole('button', { name: 'Continue with Google' });
    expect(mocks.oauth).not.toHaveBeenCalled();
  });

  it.each(['Google', 'GitHub'])(
    'shows error and re-enables %s button when signInWithOAuth fails',
    async provider => {
      mocks.oauth.mockResolvedValueOnce({
        data: {},
        error: new Error(`${provider} provider error`),
      });
      window.history.replaceState({}, '', '/login');

      render(
        <StrictMode>
          <SupabaseAuthProvider>
            <LoginPage />
          </SupabaseAuthProvider>
        </StrictMode>
      );

      const button = await screen.findByRole('button', { name: `Continue with ${provider}` });
      await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(button);

      expect(await screen.findByText(`${provider} provider error`)).toBeTruthy();
      await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    }
  );
});
