'use client';

import React, { useEffect, useId, useState } from 'react';
import { Dots, PulseGrid } from '@/components/loading';

/* Building blocks of the /login page. The page owns state and auth calls;
   these only draw. */

export function LoginLogo() {
  return (
    <div className="flex justify-center mb-4">
      <img src="/puppyone-logo.svg" alt="puppyone" width={48} height={48} className="opacity-95" />
    </div>
  );
}

export function ProviderButton({
  icon, label, loadingLabel, isLoading, disabled, onClick,
}: {
  icon: React.ReactNode;
  label: string;
  loadingLabel?: string;
  isLoading?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="relative w-full h-10 px-4 rounded-md border border-[var(--po-border)] bg-[var(--po-control)] text-[var(--po-text)] cursor-pointer text-sm font-medium transition-all hover:bg-[var(--po-control-hover)] hover:border-[var(--po-border-strong)] disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center justify-center"
    >
      <span className="absolute left-4 top-1/2 -translate-y-1/2 inline-flex h-5 w-5 items-center justify-center">
        {isLoading ? <Dots size="xs" /> : icon}
      </span>
      <span>{isLoading && loadingLabel ? loadingLabel : label}</span>
    </button>
  );
}

export function AuthDivider() {
  return (
    <div className="my-5 flex items-center gap-3 text-xs font-medium text-[var(--po-text-subtle)]">
      <div className="h-px flex-1 bg-[var(--po-border)]" />
      <span>or</span>
      <div className="h-px flex-1 bg-[var(--po-border)]" />
    </div>
  );
}

/** Small text button: "Change email", "Reset password", the Sign up / Sign in switch. */
export function TextLink({
  onClick, children, strong,
}: {
  onClick: () => void;
  children: React.ReactNode;
  strong?: boolean;
}) {
  const tone = strong
    ? 'text-[var(--po-text)] font-medium underline underline-offset-2'
    : 'text-[var(--po-text-subtle)] hover:text-[var(--po-text)]';
  return (
    <button
      type="button"
      onClick={onClick}
      className={`bg-transparent border-none p-0 cursor-pointer text-sm transition-colors ${tone}`}
    >
      {children}
    </button>
  );
}

/** Centred one-liner under a form: "Don't have an account? Sign up". */
export function SwitchLine({
  question, action, onClick,
}: {
  question: string;
  action: string;
  onClick: () => void;
}) {
  return (
    <p className="mt-5 text-center text-sm text-[var(--po-text-muted)]">
      {question}{' '}
      <TextLink strong onClick={onClick}>{action}</TextLink>
    </p>
  );
}

export function InputField({
  label, type, value, onChange, placeholder, disabled, minLength, autoFocus, autoComplete,
  readOnly, aside,
}: {
  label: string;
  type: string;
  value: string;
  onChange?: (v: string) => void;
  placeholder?: string;
  disabled?: boolean;
  minLength?: number;
  autoFocus?: boolean;
  autoComplete?: string;
  /** Shown as plain text the user cannot edit (the email after "Continue"). */
  readOnly?: boolean;
  /** Link at the right end of the label row, e.g. "Change email". */
  aside?: React.ReactNode;
}) {
  const id = useId();
  const surface = readOnly
    ? 'bg-[var(--po-control)] text-[var(--po-text-muted)] border-[var(--po-border)]'
    : 'bg-[var(--po-inset)] text-[var(--po-text)] border-[var(--po-border-strong)] focus:border-[var(--po-focus-ring)]';
  return (
    <div>
      <div className="flex items-center justify-between mb-1.5">
        <label htmlFor={id} className="block text-sm font-medium text-[var(--po-text-muted)]">{label}</label>
        {aside}
      </div>
      <input
        id={id}
        type={type}
        value={value}
        onChange={e => onChange?.(e.target.value)}
        placeholder={placeholder}
        required
        readOnly={readOnly}
        disabled={disabled}
        minLength={minLength}
        autoFocus={autoFocus}
        autoComplete={autoComplete}
        className={`w-full h-10 px-3 rounded-md border text-sm outline-none box-border transition-colors placeholder:text-[var(--po-text-disabled)] ${surface}`}
      />
    </div>
  );
}

export function SubmitButton({
  disabled,
  loading,
  children,
}: {
  disabled?: boolean;
  /** Prepends a <Dots /> spinner, the product's button spinner. */
  loading?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="submit"
      disabled={disabled}
      className="w-full h-10 px-4 rounded-md border-none bg-[var(--po-text)] text-[var(--po-text-inverse)] cursor-pointer text-sm font-semibold transition-all hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center justify-center gap-2"
    >
      {loading && <Dots size="xs" />}
      {children}
    </button>
  );
}

export function BackButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-[30px] items-center gap-1.5 bg-transparent border-none text-[var(--po-text-subtle)] hover:text-[var(--po-text)] cursor-pointer text-sm px-1 transition-colors self-start"
    >
      <ArrowLeftIcon />
      <span>{label}</span>
    </button>
  );
}

export function OtpInput({
  value, onChange, disabled, autoFocus,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  const id = useId();
  // Strip non-digits and clamp to 6 chars (handles paste of "123 456" etc.)
  const handleChange = (raw: string) => onChange(raw.replace(/\D/g, '').slice(0, 6));
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-[var(--po-text-muted)] mb-1.5">
        Verification code
      </label>
      <input
        id={id}
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="\d{6}"
        maxLength={6}
        value={value}
        onChange={e => handleChange(e.target.value)}
        placeholder="123456"
        required
        disabled={disabled}
        autoFocus={autoFocus}
        className="w-full h-12 px-3 rounded-md border border-[var(--po-border-strong)] bg-[var(--po-inset)] text-[var(--po-text)] text-center text-2xl font-sans tracking-[0.5em] outline-none box-border transition-colors focus:border-[var(--po-focus-ring)] placeholder:text-[var(--po-border-strong)]"
      />
    </div>
  );
}

export function formatCooldown(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export function Feedback({
  error, message, action,
}: {
  error: string | null;
  message: string | null;
  /** Inline follow-up after the error text, e.g. "Sign in". */
  action?: { label: string; onClick: () => void } | null;
}) {
  if (!error && !message) return null;
  return (
    <div className="mt-3">
      {error && (
        <div className="text-[var(--po-danger)] text-sm text-center px-3 py-2 bg-[color-mix(in_srgb,var(--po-danger)_10%,transparent)] rounded-lg">
          {error}
          {action && (
            <>
              {' '}
              <button
                type="button"
                onClick={action.onClick}
                className="bg-transparent border-none p-0 cursor-pointer font-medium underline underline-offset-2 text-[var(--po-danger)]"
              >
                {action.label}
              </button>
            </>
          )}
        </div>
      )}
      {message && (
        <div className="text-[var(--po-success)] text-sm text-center px-3 py-2 bg-[color-mix(in_srgb,var(--po-success)_10%,transparent)] rounded-lg">
          {message}
        </div>
      )}
    </div>
  );
}

/**
 * Full-screen overlay shown after a successful sign-in / sign-up / OTP
 * verification, while initialization runs and the next route loads. Sits on
 * top of the form so the UI doesn't snap back to an idle button.
 *
 * `setup` is the first entry of a new account: the backend creates the
 * personal space and the Get Started project, which takes ~10 s.
 */
export function PostAuthScreen({ setup }: { setup: boolean }) {
  const [grown, setGrown] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setGrown(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <div className="fixed inset-0 z-[9999] flex flex-col items-center justify-center gap-6 bg-[var(--po-inset)] font-sans">
      <img src="/puppyone-logo.svg" alt="puppyone" width={48} height={48} className="opacity-95" />
      {setup ? (
        <div className="w-[320px] flex flex-col items-center gap-4">
          <h2 className="text-xl font-semibold text-[var(--po-text)]">Setting up your space</h2>
          <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--po-border)]">
            {/* Eases toward 90% over the 30 s budget; navigation replaces it when done. */}
            <div
              className="h-full rounded-full bg-[var(--po-text)] transition-[width] duration-[20000ms] ease-out"
              style={{ width: grown ? '90%' : '8%' }}
            />
          </div>
          <ul className="w-full flex flex-col gap-2 text-sm">
            <li className="flex items-center gap-2 text-[var(--po-text-muted)]">
              <CheckIcon />
              Account
            </li>
            <li className="flex items-center gap-2 text-[var(--po-text)]">
              <span className="inline-flex w-4 justify-center"><Dots size="xs" /></span>
              Personal space and Get Started project
            </li>
          </ul>
        </div>
      ) : (
        <div className="flex items-center gap-2.5">
          <PulseGrid />
          <span className="text-sm text-[var(--po-text-muted)]">Signing you in...</span>
        </div>
      )}
    </div>
  );
}

/* ─── Icons ─── */

export function GoogleIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 533.5 544.3" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path fill="#4285f4" d="M533.5 278.4c0-17.6-1.6-34.4-4.6-50.4H272v95.3h147c-6.4 34.6-25.8 63.9-55 83.6l89 69.4c51.8-47.7 80.5-118 80.5-198z"/>
      <path fill="#34a853" d="M272 544.3c74.7 0 137.5-24.8 183.3-67.4l-89-69.4c-24.7 16.6-56.3 26.3-94.3 26.3-72.5 0-134-49-155.9-114.9l-92 71.6c41.6 82.5 127.1 153.8 247.9 153.8z"/>
      <path fill="#fbbc04" d="M116.1 318.9c-10-29.8-10-62.1 0-91.9l-92-71.6C4 211 0 240.9 0 272.4s4 61.4 24.1 116.9l92-70.4z"/>
      <path fill="#ea4335" d="M272 107.7c39.7-.6 77.6 14.7 105.8 42.9l77.5-77.5C395.1 24 334.2 0 272 0 151.2 0 65.7 71.3 24.1 155.5l92 71.6C138 161.3 199.5 107.7 272 107.7z"/>
    </svg>
  );
}

export function GithubIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M12 1C6 1 1.5 5.5 1.5 11.5c0 4.6 3 8.5 7.2 9.9.5.1.7-.2.7-.5v-1.9c-2.9.6-3.5-1.2-3.5-1.2-.5-1.2-1.2-1.6-1.2-1.6-1-.7.1-.7.1-.7 1.1.1 1.7 1.1 1.7 1.1 1 1.7 2.6 1.2 3.2.9.1-.7.4-1.2.7-1.5-2.4-.3-4.9-1.2-4.9-5.3 0-1.2.4-2.1 1.1-2.9-.1-.3-.5-1.4.1-2.9 0 0 .9-.3 3 .1 1-.3 2-.4 3.1-.4s2.1.1 3.1.4c2.1-1.4 3-.1 3-.1.6 1.5.2 2.6.1 2.9.7.8 1.1 1.7 1.1 2.9 0 4.1-2.6 5.1-5 5.4.4.3.7 1 .7 2v3c0 .3.2.6.7.5 4.2-1.4 7.2-5.3 7.2-9.9C22.5 5.5 18 1 12 1z"/>
    </svg>
  );
}

export function MailIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m3 7 9 6 9-6" />
    </svg>
  );
}

function ArrowLeftIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m15 18-6-6 6-6" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--po-success)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}
