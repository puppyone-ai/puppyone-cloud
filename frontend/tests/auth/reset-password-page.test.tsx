import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  updatePassword: vi.fn(),
  endRecoverySession: vi.fn(),
  auth: {
    session: null as { user?: { email?: string } } | null,
    isAuthReady: false,
  },
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}));

vi.mock('@/contexts/SupabaseAuthProvider', () => ({
  useAuth: () => ({
    session: mocks.auth.session,
    isAuthReady: mocks.auth.isAuthReady,
    updatePassword: mocks.updatePassword,
    endRecoverySession: mocks.endRecoverySession,
  }),
}));

vi.mock('@/components/loading', () => ({
  InlineLoading: ({ label }: { label?: string }) => <span>{label ?? 'Loading'}</span>,
}));

import ResetPasswordPage from '@/app/reset-password/page';

function mount() {
  return render(
    <StrictMode>
      <ResetPasswordPage />
    </StrictMode>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('location', { replace: mocks.replace });
  sessionStorage.clear();
  mocks.auth = {
    session: { user: { email: 'alice@example.test' } },
    isAuthReady: true,
  };
  mocks.updatePassword.mockResolvedValue(undefined);
  mocks.endRecoverySession.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sessionStorage.clear();
});

describe('/reset-password page', () => {
  it('shows verifying state while auth is booting', () => {
    mocks.auth = { session: null, isAuthReady: false };
    mount();
    expect(screen.getByText('Verifying…')).toBeTruthy();
  });

  it('shows invalid/expired link state when there is no recovery session and returns to /login', async () => {
    mocks.auth = { session: null, isAuthReady: true };
    mount();

    expect(await screen.findByText('Invalid or Expired Link')).toBeTruthy();
    expect(
      screen.getByText('This password reset link is no longer valid. Please request a new one.')
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Back to Sign In' }));
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith('/login');
    expect(mocks.updatePassword).not.toHaveBeenCalled();
  });

  it('rejects mismatched passwords before calling updatePassword', async () => {
    mount();

    const newPwd = await screen.findByPlaceholderText('At least 6 characters');
    const confirmPwd = screen.getByPlaceholderText('Re-enter your password');
    fireEvent.change(newPwd, { target: { value: 'new-password-1' } });
    fireEvent.change(confirmPwd, { target: { value: 'different-password-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update Password' }));

    expect(await screen.findByText('Passwords do not match.')).toBeTruthy();
    expect(mocks.updatePassword).not.toHaveBeenCalled();
    expect(mocks.endRecoverySession).not.toHaveBeenCalled();
  });

  it('rejects passwords shorter than 6 characters before calling updatePassword', async () => {
    mount();

    const newPwd = await screen.findByPlaceholderText('At least 6 characters');
    const confirmPwd = screen.getByPlaceholderText('Re-enter your password');
    fireEvent.change(newPwd, { target: { value: '12345' } });
    fireEvent.change(confirmPwd, { target: { value: '12345' } });
    fireEvent.submit(newPwd.closest('form')!);

    expect(await screen.findByText('Password must be at least 6 characters.')).toBeTruthy();
    expect(mocks.updatePassword).not.toHaveBeenCalled();
  });

  it('updates password, stashes email, signs out, stays on confirmation even after session clears, and auto-redirects', async () => {
    vi.useFakeTimers();
    let rerenderPage!: () => void;
    mocks.endRecoverySession.mockImplementation(async () => {
      // Simulate Supabase firing SIGNED_OUT before navigation finishes.
      mocks.auth = { session: null, isAuthReady: true };
      rerenderPage();
    });

    const view = mount();
    rerenderPage = () =>
      view.rerender(
        <StrictMode>
          <ResetPasswordPage />
        </StrictMode>
      );

    const newPwd = screen.getByPlaceholderText('At least 6 characters');
    const confirmPwd = screen.getByPlaceholderText('Re-enter your password');
    fireEvent.change(newPwd, { target: { value: 'updated-secret-99' } });
    fireEvent.change(confirmPwd, { target: { value: 'updated-secret-99' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Update Password' }));
    });

    expect(mocks.updatePassword).toHaveBeenCalledExactlyOnceWith('updated-secret-99');
    expect(mocks.endRecoverySession).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem('puppyone:reset-email')).toBe('alice@example.test');

    // Terminal success card must not flip back to "Invalid or Expired Link" when session becomes null.
    expect(screen.getByText('Password Updated')).toBeTruthy();
    expect(screen.queryByText('Invalid or Expired Link')).toBeNull();
    expect(mocks.replace).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith('/login?reset=success');
  });

  it('keeps success state if post-reset endRecoverySession throws and allows manual navigation to /login', async () => {
    mocks.endRecoverySession.mockRejectedValueOnce(new Error('network blip'));
    mount();

    fireEvent.change(await screen.findByPlaceholderText('At least 6 characters'), {
      target: { value: 'updated-secret-99' },
    });
    fireEvent.change(screen.getByPlaceholderText('Re-enter your password'), {
      target: { value: 'updated-secret-99' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Update Password' }));

    expect(await screen.findByText('Password Updated')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Continue to Sign In/i }));
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith('/login?reset=success');
  });

  it('surfaces backend updatePassword failure without clearing the form into success', async () => {
    mocks.updatePassword.mockRejectedValueOnce(
      new Error('New password should be different from the old password.')
    );
    mount();

    fireEvent.change(await screen.findByPlaceholderText('At least 6 characters'), {
      target: { value: 'same-old-password' },
    });
    fireEvent.change(screen.getByPlaceholderText('Re-enter your password'), {
      target: { value: 'same-old-password' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Update Password' }));

    expect(
      await screen.findByText('New password should be different from the old password.')
    ).toBeTruthy();
    expect(screen.queryByText('Password Updated')).toBeNull();
    expect(mocks.endRecoverySession).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('puppyone:reset-email')).toBeNull();
  });
});
