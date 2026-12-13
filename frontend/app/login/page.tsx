'use client';

import React, { Suspense, useState, useCallback, useEffect, useRef } from 'react';
import { useAuth } from '@/contexts/SupabaseAuthProvider';
import { useRouter, useSearchParams } from 'next/navigation';
import { AUTH_ERROR_MESSAGES } from '@/features/auth/auth-errors';
import { isDelegatedIntent, loginReturnPath } from '@/features/auth/login-intent';
import { PulseGrid, Dots } from '@/components/loading';
import {
  AuthDivider,
  BackButton,
  Feedback,
  GithubIcon,
  GoogleIcon,
  InputField,
  LoginLogo,
  MailIcon,
  OtpInput,
  PostAuthScreen,
  ProviderButton,
  SubmitButton,
  SwitchLine,
  TextLink,
  formatCooldown,
} from '@/features/auth/components/login-parts';
import type { SignInProvider } from '@/features/auth/login-intent';

const URL_ERROR_MESSAGES: Record<string, string> = {
  signup_link_deprecated:
    'Email verification now uses a 6-digit code. Please sign in (or create your account) to receive a fresh code.',
  confirmation_failed:
    'That confirmation link is invalid or has expired. Please request a new one.',
  invalid_confirmation_link:
    'That confirmation link is invalid. Please try again.',
  ...AUTH_ERROR_MESSAGES,
};

const URL_SUCCESS_MESSAGES: Record<string, string> = {
  reset: 'Password updated. Please sign in with your new password.',
};

/**
 * The flow follows Cursor's: the first screen signs in, with a "Sign up"
 * link at the bottom; Continue never asks the server whether the email has
 * an account. Sign-up has its own two screens (name + email, then password
 * or email code). `?mode=signup` opens sign-up directly (the App's Sign up).
 */
type AuthView = 'main' | 'signin' | 'signup' | 'signup-password' | 'verify-otp' | 'forgot';

/** What the 6-digit code on the verify screen is for; decides how to resend. */
type OtpPurpose = 'confirm-signup' | 'signin-code' | 'signup-code';

const RESEND_COOLDOWN_SECONDS = 300; // 5 minutes

/**
 * Default export wraps the inner page in <Suspense> because
 * useSearchParams() forces client-side rendering and Next.js 15
 * requires an explicit Suspense boundary during prerender.
 * Without this wrapper the production build fails with:
 *   "useSearchParams() should be wrapped in a suspense boundary at page /login"
 */
export default function LoginPage() {
  return (
    <Suspense fallback={<LoginPageFallback />}>
      <LoginPageInner />
    </Suspense>
  );
}

function LoginPageFallback() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-[var(--po-inset)]">
      <PulseGrid />
    </div>
  );
}


const NO_ACCOUNT_CODE = 'otp_disabled';

function errorField(e: unknown, field: 'code' | 'status'): unknown {
  return typeof e === 'object' && e !== null ? (e as Record<string, unknown>)[field] : undefined;
}

function authErrorMessage(e: unknown, fallback: string): string {
  if (errorField(e, 'code') === 'over_email_send_rate_limit' || errorField(e, 'status') === 429) {
    return 'Too many emails were sent. Wait a few minutes and try again.';
  }
  return e instanceof Error ? e.message : fallback;
}

/** Sign-in never says whether the email has an account (Cursor does the same). */
function signInErrorMessage(e: unknown): string {
  const text = e instanceof Error ? e.message : '';
  if (errorField(e, 'code') === 'invalid_credentials' || /invalid login credentials/i.test(text)) {
    return 'Invalid email or password';
  }
  return authErrorMessage(e, 'Sign-in failed');
}

function resendLabel(cooldown: number, sending: boolean): string {
  if (cooldown > 0) return `Resend code in ${formatCooldown(cooldown)}`;
  return sending ? 'Sending…' : "Didn't get a code? Resend";
}

function ProviderChoices({
  providers, loading, disabled, onPick,
}: {
  providers: SignInProvider[];
  loading: string | null;
  disabled: boolean;
  onPick: (provider: 'google' | 'github') => void;
}) {
  if (!providers.some(provider => provider !== 'email')) return null;
  return (
    <>
      <div className="flex flex-col gap-3">
        {providers.includes('google') && (
          <ProviderButton
            icon={<GoogleIcon />}
            label="Continue with Google"
            loadingLabel="Redirecting..."
            isLoading={loading === 'google'}
            disabled={disabled}
            onClick={() => onPick('google')}
          />
        )}
        {providers.includes('github') && (
          <ProviderButton
            icon={<GithubIcon />}
            label="Continue with GitHub"
            loadingLabel="Redirecting..."
            isLoading={loading === 'github'}
            disabled={disabled}
            onClick={() => onPick('github')}
          />
        )}
      </div>
      <AuthDivider />
    </>
  );
}

function LoginPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const {
    session,
    signInWithProvider,
    signInWithOtp,
    signInWithEmail,
    signUpWithEmail,
    verifyEmailOtp,
    resendConfirmation,
    resetPassword,
    isAuthReady,
    authError,
    availableProviders,
    loginIntent,
    finishSignIn,
  } = useAuth();

  // Desktop and the PuppyOne website own their sessions; this page only hands off.
  const delegatedAuthState = isDelegatedIntent(loginIntent) ? loginIntent.state : null;

  const [view, setView] = useState<AuthView>('main');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpPurpose, setOtpPurpose] = useState<OtpPurpose>('confirm-signup');
  const [otpBackView, setOtpBackView] = useState<AuthView>('main');
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [needsVerification, setNeedsVerification] = useState(false);
  // Sign-up hit an address that already has an account: offer "Sign in".
  const [existingAccount, setExistingAccount] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);

  // True the moment auth succeeds and we navigate away. Until the next
  // route mounts, Next.js keeps this page on screen; the overlay stops the
  // form from snapping back to its idle state.
  const [redirecting, setRedirecting] = useState(false);
  // A new account's first entry: the overlay says "Setting up your space".
  const [settingUp, setSettingUp] = useState(false);
  const cooldownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const autoSubmittedRef = useRef(false);
  const autoOAuthProviderRef = useRef<'google' | 'github' | null>(null);
  const autoDelegatedCompleteRef = useRef(false);
  const navigationCommittedRef = useRef(false);

  const clearFeedback = useCallback(() => {
    setError(null);
    setMessage(null);
    setExistingAccount(false);
  }, []);

  const startResendCooldown = useCallback(() => {
    setResendCooldown(RESEND_COOLDOWN_SECONDS);
    if (cooldownTimerRef.current) clearInterval(cooldownTimerRef.current);
    cooldownTimerRef.current = setInterval(() => {
      setResendCooldown(prev => {
        if (prev <= 1) {
          if (cooldownTimerRef.current) {
            clearInterval(cooldownTimerRef.current);
            cooldownTimerRef.current = null;
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
  }, []);

  useEffect(() => {
    return () => {
      if (cooldownTimerRef.current) clearInterval(cooldownTimerRef.current);
    };
  }, []);

  // The App's "Sign up" opens /login?mode=signup.
  useEffect(() => {
    if (searchParams?.get('mode') !== 'signup') return;
    setView(current => (current === 'main' ? 'signup' : current));
  }, [searchParams]);

  useEffect(() => {
    const errorCode = searchParams?.get('error');
    const resetFlag = searchParams?.get('reset');
    if (!errorCode && !resetFlag) return;
    if (errorCode) {
      setError(URL_ERROR_MESSAGES[errorCode] ?? 'Something went wrong. Please try again.');
    }
    if (resetFlag && URL_SUCCESS_MESSAGES.reset) {
      setMessage(URL_SUCCESS_MESSAGES.reset);

      // /reset-password stashes the user's email in sessionStorage right
      // before signing out. If we have it, pre-fill the form and jump
      // straight to the password step so the user doesn't have to retype
      // their email (and never sees the empty "missing email" state).
      let storedEmail: string | null = null;
      if (typeof window !== 'undefined') {
        try {
          storedEmail = window.sessionStorage.getItem('puppyone:reset-email');
          if (storedEmail) {
            window.sessionStorage.removeItem('puppyone:reset-email');
          }
        } catch {
          // sessionStorage unavailable — fall back to the email-first view.
        }
      }
      if (storedEmail) {
        setEmail(storedEmail);
        setView('signin');
      }
      // If no stored email, leave view as 'main' so the user can type it in.
    }
    // Clean up the URL so the banner doesn't reappear on every
    // navigation. Preserve ``redirect=`` if present so the post-auth
    // bounce destination survives this cleanup — without this, an
    // unrelated ?error= or ?reset= arriving alongside the invite
    // bounce would wipe the redirect target and dump the user at /home.
    // Remove transient feedback without discarding the Desktop attempt.
    if (loginIntent) window.history.replaceState(window.history.state, '', loginReturnPath(loginIntent));
  }, [searchParams, loginIntent]);

  /** Switch screens; the email (and name) stay, everything else resets. */
  const goTo = useCallback((next: AuthView) => {
    setView(next);
    setPassword('');
    setOtpCode('');
    setNeedsVerification(false);
    clearFeedback();
  }, [clearFeedback]);

  const completeLogin = useCallback(async (kind: 'signin' | 'setup' = 'signin') => {
    // Desktop and the website initialize the account themselves.
    setSettingUp(kind === 'setup' && !isDelegatedIntent(loginIntent));
    setRedirecting(true);
    const destination = await finishSignIn();
    if (navigationCommittedRef.current) return;
    navigationCommittedRef.current = true;
    if (isDelegatedIntent(loginIntent)) window.location.assign(destination);
    else router.push(destination);
  }, [finishSignIn, loginIntent, router]);

  const handleOAuthSignIn = async (provider: 'google' | 'github') => {
    if (process.env.NEXT_PUBLIC_AUTH_EMAIL_ONLY === 'true') return;
    clearFeedback();
    setLoading(provider);
    try {
      await signInWithProvider(provider);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Sign-in failed');
    } finally {
      setLoading(null);
    }
  };

  useEffect(() => {
    const queryEmail = searchParams?.get('email')?.trim();
    if (!queryEmail) return;
    setEmail((current) => current || queryEmail);
  }, [searchParams]);

  useEffect(() => {
    const provider = searchParams?.get('provider');
    if (process.env.NEXT_PUBLIC_AUTH_EMAIL_ONLY === 'true') return;
    if (provider !== 'google' && provider !== 'github') return;
    if (!isAuthReady || !availableProviders.includes(provider) || session || searchParams?.has('error')) return;
    if (autoOAuthProviderRef.current === provider) return;

    autoOAuthProviderRef.current = provider;
    void handleOAuthSignIn(provider);
  }, [searchParams, isAuthReady, availableProviders, session]);

  useEffect(() => {
    if (!isAuthReady || !delegatedAuthState || !session || redirecting || autoDelegatedCompleteRef.current) return;
    autoDelegatedCompleteRef.current = true;
    setRedirecting(true);
    completeLogin().catch((e: unknown) => {
      setRedirecting(false);
      setError(e instanceof Error ? e.message : 'Sign-in handoff failed.');
    });
  }, [isAuthReady, delegatedAuthState, session, redirecting, completeLogin]);

  // First screen: Continue only changes screens; it never asks the server
  // whether this email has an account.
  const handleContinue = (e: React.FormEvent) => {
    e.preventDefault();
    goTo('signin');
  };

  const handleSignUpContinue = (e: React.FormEvent) => {
    e.preventDefault();
    setName(current => current.trim());
    goTo('signup-password');
  };

  // Switch to the code screen; `back` is where "Change email" returns to.
  const beginOtp = useCallback((purpose: OtpPurpose, back: AuthView, withMessage?: string) => {
    setOtpPurpose(purpose);
    setOtpBackView(back);
    setOtpCode('');
    autoSubmittedRef.current = false;
    setView('verify-otp');
    setError(null);
    setMessage(withMessage ?? null);
  }, []);

  // An address without an account gets the same answer as one with an
  // account, so this screen never reveals whether an email is registered.
  const sendSignInCode = useCallback(async () => {
    try {
      await signInWithOtp(email, { createUser: false });
    } catch (e: unknown) {
      if (errorField(e, 'code') !== NO_ACCOUNT_CODE) throw e;
    }
  }, [signInWithOtp, email]);

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    clearFeedback();
    setNeedsVerification(false);
    setLoading('password');
    try {
      await signInWithEmail(email, password);
      await completeLogin();
    } catch (e: unknown) {
      setRedirecting(false);
      const msg = e instanceof Error ? e.message : '';
      setError(signInErrorMessage(e));
      if (msg.toLowerCase().includes('email not confirmed')) {
        setNeedsVerification(true);
      }
    } finally {
      setLoading(null);
    }
  };

  const handleSignInCode = async () => {
    clearFeedback();
    setLoading('signin-code');
    try {
      await sendSignInCode();
      startResendCooldown();
      beginOtp('signin-code', 'main', `If ${email} has an account, a 6-digit code is on its way.`);
    } catch (e: unknown) {
      setError(authErrorMessage(e, 'Failed to send code'));
    } finally {
      setLoading(null);
    }
  };

  // From signin error: send a fresh code and jump to OTP view.
  const handleStartVerification = async () => {
    clearFeedback();
    setNeedsVerification(false);
    setLoading('start-verify');
    try {
      await resendConfirmation(email);
      startResendCooldown();
      beginOtp('confirm-signup', 'main', `We sent a 6-digit code to ${email}. Enter it below to finish signing in.`);
    } catch (e: unknown) {
      setError(authErrorMessage(e, 'Failed to send verification code'));
    } finally {
      setLoading(null);
    }
  };

  const handleResendCode = async () => {
    if (resendCooldown > 0) return;
    clearFeedback();
    setLoading('resend');
    try {
      if (otpPurpose === 'signin-code') await sendSignInCode();
      else if (otpPurpose === 'signup-code') await signInWithOtp(email, { createUser: true, fullName: name });
      else await resendConfirmation(email);
      startResendCooldown();
      setMessage('A new code is on its way to your inbox.');
    } catch (e: unknown) {
      setError(authErrorMessage(e, 'Failed to resend code'));
    } finally {
      setLoading(null);
    }
  };

  const handleSignUp = async (e: React.FormEvent) => {
    e.preventDefault();
    clearFeedback();
    setLoading('signup');
    try {
      const result = await signUpWithEmail(email, password, name || undefined);
      if (result.alreadyRegistered) {
        // Supabase sent nothing; never claim a code is on its way.
        setExistingAccount(true);
        setError('This email already has an account.');
      } else if (result.needsEmailConfirmation) {
        startResendCooldown();
        beginOtp('confirm-signup', 'signup');
        setPassword('');
      } else {
        await completeLogin('setup');
      }
    } catch (e: unknown) {
      setRedirecting(false);
      setError(authErrorMessage(e, 'Sign-up failed'));
    } finally {
      setLoading(null);
    }
  };

  // Sign up without a password: the account is created by the emailed code.
  const handleSignUpCode = async () => {
    clearFeedback();
    setLoading('signup-code');
    try {
      await signInWithOtp(email, { createUser: true, fullName: name || undefined });
      startResendCooldown();
      beginOtp('signup-code', 'signup');
    } catch (e: unknown) {
      setError(authErrorMessage(e, 'Failed to send code'));
    } finally {
      setLoading(null);
    }
  };

  const handleVerifyOtp = useCallback(async (code: string) => {
    if (loading !== null) return;
    if (code.length !== 6) {
      setError('Please enter all 6 digits.');
      return;
    }
    clearFeedback();
    setLoading('verify');
    try {
      await verifyEmailOtp(email, code);
      await completeLogin(otpPurpose === 'signin-code' ? 'signin' : 'setup');
    } catch (e: unknown) {
      setRedirecting(false);
      const msg = e instanceof Error ? e.message : 'Invalid or expired code';
      setError(msg);
      setOtpCode('');
      autoSubmittedRef.current = false;
    } finally {
      setLoading(null);
    }
  }, [loading, clearFeedback, verifyEmailOtp, email, completeLogin, otpPurpose]);

  // Auto-submit when 6 digits are entered (industry-standard UX).
  useEffect(() => {
    if (
      view === 'verify-otp' &&
      otpCode.length === 6 &&
      loading === null &&
      !autoSubmittedRef.current
    ) {
      autoSubmittedRef.current = true;
      void handleVerifyOtp(otpCode);
    }
  }, [view, otpCode, loading, handleVerifyOtp]);

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    clearFeedback();
    setLoading('forgot');
    try {
      await resetPassword(email);
      setMessage('Check your email for the password reset link.');
    } catch (e: unknown) {
      setError(authErrorMessage(e, 'Failed to send reset link'));
    } finally {
      setLoading(null);
    }
  };

  const disabled = !isAuthReady || loading !== null || redirecting;

  if (redirecting) {
    return <PostAuthScreen setup={settingUp} />;
  }

  const back = BACK_LINKS[view];
  const backTarget = view === 'verify-otp' ? otpBackView : back?.to;

  return (
    <div className="min-h-screen flex items-center justify-center bg-[var(--po-inset)] text-[var(--po-text)] p-6 font-sans">
      <div className="w-[380px] p-6">
        <div className="flex flex-col gap-2.5">
          {/* Back navigation — above logo, only on sub-views */}
          {back && backTarget && (
            <div className="mb-2">
              <BackButton onClick={() => goTo(backTarget)} label={back.label} />
            </div>
          )}

          <LoginLogo />

          {/* ── ① Sign in: providers + email ── */}
          {view === 'main' && (
            <div className="animate-fade-in">
              <div className="mb-8 text-center">
                <h1 className="text-2xl font-semibold text-[var(--po-text)]">Sign in to puppyone</h1>
              </div>

              <ProviderChoices providers={availableProviders} loading={loading} disabled={disabled} onPick={handleOAuthSignIn} />

              <form onSubmit={handleContinue} className="flex flex-col gap-3">
                <InputField
                  label="Email"
                  type="email"
                  value={email}
                  onChange={setEmail}
                  placeholder="Your email address"
                  autoComplete="email"
                  disabled={disabled}
                />
                <SubmitButton disabled={disabled}>Continue with email</SubmitButton>
              </form>

              <Feedback error={error ?? authError} message={message} />

              <SwitchLine question="Don't have an account?" action="Sign up" onClick={() => goTo('signup')} />
            </div>
          )}

          {/* ── ② Sign in: password or email code ── */}
          {view === 'signin' && (
            <div className="animate-fade-in">
              <div className="mb-6 text-center">
                <h2 className="text-xl font-semibold text-[var(--po-text)]">Sign in</h2>
              </div>

              <ProviderButton
                icon={<MailIcon />}
                label="Email sign-in code"
                loadingLabel="Sending code…"
                isLoading={loading === 'signin-code'}
                disabled={disabled}
                onClick={handleSignInCode}
              />

              <form onSubmit={handleSignIn} className="mt-4 flex flex-col gap-3">
                <InputField
                  label="Email"
                  type="email"
                  value={email}
                  readOnly
                  autoComplete="username"
                  aside={<TextLink onClick={() => goTo('main')}>Change email</TextLink>}
                />
                <InputField
                  label="Password"
                  type="password"
                  value={password}
                  onChange={setPassword}
                  placeholder="Enter your password"
                  disabled={disabled}
                  minLength={6}
                  autoFocus
                  autoComplete="current-password"
                  aside={<TextLink onClick={() => goTo('forgot')}>Reset password</TextLink>}
                />
                <SubmitButton disabled={disabled} loading={loading === 'password'}>
                  {loading === 'password' ? 'Signing in…' : 'Sign in'}
                </SubmitButton>
              </form>

              <Feedback error={error ?? authError} message={message} />

              {needsVerification && (
                <div className="mt-3">
                  <button
                    type="button"
                    onClick={handleStartVerification}
                    disabled={disabled}
                    className="w-full h-10 px-4 rounded-md border border-[var(--po-border)] bg-[var(--po-control)] text-[var(--po-text)] cursor-pointer text-sm font-medium transition-all hover:bg-[var(--po-control-hover)] hover:border-[var(--po-border-strong)] disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center justify-center gap-2"
                  >
                    {loading === 'start-verify' && <Dots size="xs" />}
                    {loading === 'start-verify' ? 'Sending code…' : 'Verify your email'}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* ── ③ Create your account: providers + name + email ── */}
          {view === 'signup' && (
            <div className="animate-fade-in">
              <div className="mb-8 text-center">
                <h1 className="text-2xl font-semibold text-[var(--po-text)]">Create your account</h1>
              </div>

              <ProviderChoices providers={availableProviders} loading={loading} disabled={disabled} onPick={handleOAuthSignIn} />

              <form onSubmit={handleSignUpContinue} className="flex flex-col gap-3">
                <InputField
                  label="Name"
                  type="text"
                  value={name}
                  onChange={setName}
                  placeholder="Your name"
                  autoComplete="name"
                  disabled={disabled}
                />
                <InputField
                  label="Email"
                  type="email"
                  value={email}
                  onChange={setEmail}
                  placeholder="Your email address"
                  autoComplete="email"
                  disabled={disabled}
                />
                <SubmitButton disabled={disabled}>Continue</SubmitButton>
              </form>

              <Feedback error={error ?? authError} message={message} />

              <SwitchLine question="Already have an account?" action="Sign in" onClick={() => goTo('main')} />
            </div>
          )}

          {/* ── ④ Create your account: password or email code ── */}
          {view === 'signup-password' && (
            <div className="animate-fade-in">
              <div className="mb-6 text-center">
                <h2 className="text-xl font-semibold text-[var(--po-text)]">Create your account</h2>
              </div>

              <form onSubmit={handleSignUp} className="flex flex-col gap-3">
                <InputField
                  label="Email"
                  type="email"
                  value={email}
                  readOnly
                  autoComplete="username"
                  aside={<TextLink onClick={() => goTo('signup')}>Change email</TextLink>}
                />
                <ProviderButton
                  icon={<MailIcon />}
                  label="Continue with email code"
                  loadingLabel="Sending code…"
                  isLoading={loading === 'signup-code'}
                  disabled={disabled}
                  onClick={handleSignUpCode}
                />
                <InputField
                  label="Password"
                  type="password"
                  value={password}
                  onChange={setPassword}
                  placeholder="Create a password"
                  disabled={disabled}
                  minLength={6}
                  autoFocus
                  autoComplete="new-password"
                />
                <SubmitButton disabled={disabled} loading={loading === 'signup'}>
                  {loading === 'signup' ? 'Creating account…' : 'Continue'}
                </SubmitButton>
              </form>

              <Feedback
                error={error ?? authError}
                message={message}
                action={existingAccount ? { label: 'Sign in', onClick: () => goTo('signin') } : null}
              />
            </div>
          )}

          {/* ── ⑤ Check your email ── */}
          {view === 'verify-otp' && (
            <div className="animate-fade-in">
              <div className="mb-6 text-center">
                <h2 className="text-xl font-semibold text-[var(--po-text)]">Check your email</h2>
                <p className="mt-1 text-sm text-[var(--po-text-muted)]">
                  Enter the 6-digit code we sent to
                </p>
                <p className="text-sm text-[var(--po-text)] font-medium">{email}</p>
              </div>

              <form
                onSubmit={(e) => { e.preventDefault(); void handleVerifyOtp(otpCode); }}
                className="flex flex-col gap-3"
              >
                <OtpInput
                  value={otpCode}
                  onChange={(v) => {
                    setOtpCode(v);
                    if (error) setError(null);
                  }}
                  disabled={disabled}
                  autoFocus
                />
                <SubmitButton disabled={disabled || otpCode.length !== 6} loading={loading === 'verify'}>
                  {loading === 'verify' ? 'Verifying…' : 'Verify & Continue'}
                </SubmitButton>
              </form>

              <Feedback error={error ?? authError} message={message} />

              <div className="mt-4 text-center">
                <button
                  type="button"
                  onClick={handleResendCode}
                  disabled={disabled || resendCooldown > 0}
                  className="h-[30px] bg-transparent border-none text-[var(--po-text-subtle)] enabled:hover:text-[var(--po-text)] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer text-sm px-1 transition-colors inline-flex items-center justify-center gap-2"
                >
                  {loading === 'resend' && <Dots size="xs" />}
                  {resendLabel(resendCooldown, loading === 'resend')}
                </button>
              </div>
            </div>
          )}

          {/* ── Forgot Password View ── */}
          {view === 'forgot' && (
            <div className="animate-fade-in">
              <div className="mb-6 text-center">
                <h2 className="text-xl font-semibold text-[var(--po-text)]">Reset your password</h2>
                <p className="mt-1 text-sm text-[var(--po-text-muted)]">{email}</p>
              </div>

              <form onSubmit={handleForgotPassword} className="flex flex-col gap-3">
                <SubmitButton disabled={disabled} loading={loading === 'forgot'}>
                  {loading === 'forgot' ? 'Sending…' : 'Send Reset Link'}
                </SubmitButton>
              </form>

              <Feedback error={error ?? authError} message={message} />
            </div>
          )}

          {/* Terms */}
          <p className="text-[11px] text-[var(--po-text-subtle)] text-center mt-4">
            By continuing you agree to our Terms and Privacy Policy.
          </p>
        </div>
      </div>
    </div>
  );
}

/** Top-left link on the inner screens; the code screen returns to where it came from. */
const BACK_LINKS: Partial<Record<AuthView, { label: string; to?: AuthView }>> = {
  signin: { label: 'Change method', to: 'main' },
  'signup-password': { label: 'Change method', to: 'signup' },
  'verify-otp': { label: 'Change email' },
  forgot: { label: 'Back', to: 'signin' },
};
