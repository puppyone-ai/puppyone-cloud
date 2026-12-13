import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createBrowserClient: vi.fn(),
  session: null as { access_token: string; refresh_token: string; user: { id: string; email: string } } | null,
  listeners: new Set<(event: string, session: unknown) => void>(),
  signOut: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock('@supabase/ssr', () => ({
  createBrowserClient: mocks.createBrowserClient,
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/home',
}));

import { SupabaseAuthProvider, useAuth } from '@/contexts/SupabaseAuthProvider';

function SignOutProbe() {
  const { session, userId, isAuthReady, signOut, endRecoverySession, getAccessToken } = useAuth();
  return (
    <div>
      <span data-testid="ready">{String(isAuthReady)}</span>
      <span data-testid="user">{userId ?? 'none'}</span>
      <span data-testid="email">{session?.user?.email ?? 'none'}</span>
      <button type="button" onClick={() => void endRecoverySession()}>
        End recovery
      </button>
      <button type="button" onClick={() => void signOut()}>
        Sign out
      </button>
      <button
        type="button"
        onClick={async () => {
          const token = await getAccessToken();
          document.body.dataset.lastToken = token ?? 'none';
        }}
      >
        Read token
      </button>
    </div>
  );
}

let locationState: { href: string; origin: string; pathname: string };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://auth.example.test');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'public-key');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000');

  mocks.listeners.clear();
  mocks.session = {
    access_token: 'access-token-1',
    refresh_token: 'refresh-token-1',
    user: { id: 'user-42', email: 'alice@example.test' },
  };

  mocks.getSession.mockImplementation(async () => ({
    data: { session: mocks.session },
    error: null,
  }));

  mocks.signOut.mockImplementation(async () => {
    mocks.session = null;
    mocks.listeners.forEach(listener => listener('SIGNED_OUT', null));
    return { error: null };
  });

  mocks.createBrowserClient.mockReturnValue({
    auth: {
      getSession: mocks.getSession,
      onAuthStateChange: vi.fn((listener: (event: string, session: unknown) => void) => {
        mocks.listeners.add(listener);
        return {
          data: {
            subscription: {
              unsubscribe: () => mocks.listeners.delete(listener),
            },
          },
        };
      }),
      signOut: mocks.signOut,
    },
  });

  locationState = {
    href: 'http://localhost:3000/home',
    origin: 'http://localhost:3000',
    pathname: '/home',
  };
  vi.stubGlobal('location', locationState);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Web sign-out', () => {
  it('ends the recovery session without navigating away from the confirmation', async () => {
    locationState.pathname = '/reset-password';
    locationState.href = locationState.origin + locationState.pathname;
    render(
      <SupabaseAuthProvider>
        <SignOutProbe />
      </SupabaseAuthProvider>
    );
    await waitFor(() => expect(screen.getByTestId('user').textContent).toBe('user-42'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'End recovery' }));
    });
    expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith({ scope: 'local' });
    expect(screen.getByTestId('user').textContent).toBe('none');
    expect(locationState.href).toBe('http://localhost:3000/reset-password');
  });

  it('revokes only the local session, clears React auth state, and redirects to /login', async () => {
    render(
      <SupabaseAuthProvider>
        <SignOutProbe />
      </SupabaseAuthProvider>
    );

    await waitFor(() => expect(screen.getByTestId('ready').textContent).toBe('true'));
    expect(screen.getByTestId('user').textContent).toBe('user-42');
    expect(screen.getByTestId('email').textContent).toBe('alice@example.test');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    });

    // Must pass scope: 'local' so independent sessions (e.g. Desktop) stay signed in.
    expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith({ scope: 'local' });
    expect(screen.getByTestId('user').textContent).toBe('none');
    expect(screen.getByTestId('email').textContent).toBe('none');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Read token' }));
    });
    expect(document.body.dataset.lastToken).toBe('none');
    expect(locationState.href).toBe('/login');
  });

  it('clears the real @supabase/ssr browser cookie jar when signing out locally', async () => {
    const actualSsr = await vi.importActual<typeof import('@supabase/ssr')>('@supabase/ssr');
    const jar = new Map<string, string>();
    const requests: Request[] = [];
    const payload = btoa(
      JSON.stringify({ sub: 'user-42', exp: Math.floor(Date.now() / 1000) + 3600 })
    )
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${payload}.sig`;
    const realClient = actualSsr.createBrowserClient('https://auth.example.test', 'public-key', {
      isSingleton: false,
      cookies: {
        getAll: () => [...jar].map(([name, value]) => ({ name, value })),
        setAll: values => {
          values.forEach(({ name, value }) => (value ? jar.set(name, value) : jar.delete(name)));
        },
      },
      global: {
        fetch: async (input, init) => {
          const req = new Request(input, init);
          requests.push(req);
          if (req.url.includes('/auth/v1/logout')) return new Response(null, { status: 204 });
          return Response.json({ id: 'user-42', email: 'alice@example.test' });
        },
      },
    });
    await realClient.auth.setSession({ access_token: jwt, refresh_token: 'refresh-1' });
    expect(jar.size).toBeGreaterThan(0);

    mocks.createBrowserClient.mockReturnValue(realClient);
    render(
      <SupabaseAuthProvider>
        <SignOutProbe />
      </SupabaseAuthProvider>
    );

    await waitFor(() => expect(screen.getByTestId('ready').textContent).toBe('true'));
    expect(screen.getByTestId('user').textContent).toBe('user-42');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    });

    expect(jar.size).toBe(0);
    expect(requests.some(r => r.url.endsWith('/auth/v1/logout?scope=local'))).toBe(true);
    expect(locationState.href).toBe('/login');
    await realClient.auth.stopAutoRefresh();
  });

  it('still redirects to /login even if supabase.auth.signOut throws', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.signOut.mockRejectedValueOnce(new Error('network unavailable'));

    render(
      <SupabaseAuthProvider>
        <SignOutProbe />
      </SupabaseAuthProvider>
    );

    await waitFor(() => expect(screen.getByTestId('ready').textContent).toBe('true'));

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    });

    expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith({ scope: 'local' });
    expect(locationState.href).toBe('/login');
    expect(errorLog).toHaveBeenCalled();
  });
});
