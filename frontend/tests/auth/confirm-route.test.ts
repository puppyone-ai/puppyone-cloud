// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createAuthServerClient: vi.fn(),
  verifyOtp: vi.fn(),
  cookieSet: vi.fn(),
  cookieGetAll: vi.fn(() => []),
}));

vi.mock('@/features/auth/supabase/server-client', () => ({
  createAuthServerClient: mocks.createAuthServerClient,
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    getAll: mocks.cookieGetAll,
    set: mocks.cookieSet,
  }),
}));

import { GET } from '@/app/auth/confirm/route';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.example.test');
  mocks.createAuthServerClient.mockReturnValue({
    auth: { verifyOtp: mocks.verifyOtp },
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('/auth/confirm route', () => {
  it('redirects to /reset-password when recovery token_hash is valid', async () => {
    mocks.verifyOtp.mockResolvedValueOnce({ data: { session: { access_token: 'tok' } }, error: null });

    const response = await GET(
      new Request('https://app.example.test/auth/confirm?token_hash=valid-hash&type=recovery&next=/reset-password')
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://app.example.test/reset-password');
    expect(mocks.verifyOtp).toHaveBeenCalledExactlyOnceWith({
      token_hash: 'valid-hash',
      type: 'recovery',
    });
  });

  it('redirects to safe next path for valid email_change token_hash', async () => {
    mocks.verifyOtp.mockResolvedValueOnce({ data: { session: null }, error: null });

    const response = await GET(
      new Request('https://app.example.test/auth/confirm?token_hash=email-hash&type=email_change&next=/settings')
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://app.example.test/settings');
    expect(mocks.verifyOtp).toHaveBeenCalledExactlyOnceWith({
      token_hash: 'email-hash',
      type: 'email_change',
    });
  });

  it.each(['//evil.example', '/\\evil.example', 'https://evil.example/steal'])(
    'falls back to /home when next is an unsafe redirect target (%s)',
    async unsafeNext => {
      mocks.verifyOtp.mockResolvedValueOnce({ data: { session: null }, error: null });

      const response = await GET(
        new Request(
          `https://app.example.test/auth/confirm?token_hash=email-hash&type=email_change&next=${encodeURIComponent(unsafeNext)}`
        )
      );

      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe('https://app.example.test/home');
    }
  );

  it('redirects with confirmation_failed when token_hash is expired', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.verifyOtp.mockResolvedValueOnce({
      data: { session: null },
      error: { message: 'Email link is invalid or has expired' },
    });

    const response = await GET(
      new Request('https://app.example.test/auth/confirm?token_hash=expired-hash&type=recovery')
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://app.example.test/login?error=confirmation_failed');
    expect(mocks.verifyOtp).toHaveBeenCalledExactlyOnceWith({
      token_hash: 'expired-hash',
      type: 'recovery',
    });
    expect(errorLog).toHaveBeenCalled();
  });

  it('redirects with confirmation_failed when token_hash was already consumed', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.verifyOtp.mockResolvedValueOnce({
      data: { session: null },
      error: { message: 'One-time token not found' },
    });

    const response = await GET(
      new Request('https://app.example.test/auth/confirm?token_hash=used-once-hash&type=recovery')
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://app.example.test/login?error=confirmation_failed');
    expect(mocks.verifyOtp).toHaveBeenCalledExactlyOnceWith({
      token_hash: 'used-once-hash',
      type: 'recovery',
    });
    expect(errorLog).toHaveBeenCalled();
  });

  it('rejects missing token_hash or type without invoking Supabase', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    const missingHash = await GET(new Request('https://app.example.test/auth/confirm?type=recovery'));
    expect(missingHash.status).toBe(307);
    expect(missingHash.headers.get('location')).toBe(
      'https://app.example.test/login?error=invalid_confirmation_link'
    );

    const missingType = await GET(new Request('https://app.example.test/auth/confirm?token_hash=abc'));
    expect(missingType.status).toBe(307);
    expect(missingType.headers.get('location')).toBe(
      'https://app.example.test/login?error=invalid_confirmation_link'
    );

    expect(mocks.verifyOtp).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledTimes(2);
  });

  it('redirects legacy type=signup links to signup_link_deprecated without calling verifyOtp', async () => {
    const warnLog = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await GET(
      new Request('https://app.example.test/auth/confirm?token_hash=legacy-hash&type=signup')
    );

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'https://app.example.test/login?error=signup_link_deprecated'
    );
    expect(mocks.verifyOtp).not.toHaveBeenCalled();
    expect(warnLog).toHaveBeenCalled();
  });
});
