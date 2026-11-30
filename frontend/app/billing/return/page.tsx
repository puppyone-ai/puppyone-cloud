import { headers } from 'next/headers';
import Link from 'next/link';
import { desktopSchemeForHost } from '@/features/chat-apps/desktop-link';

type ReturnSearchParams = {
  success?: string | string[];
  cancelled?: string | string[];
  canceled?: string | string[];
};

type ReturnState = 'success' | 'cancelled' | 'portal';

function resolveRequestHostname(rawHost: string | null): string {
  const candidate = rawHost?.split(',')[0]?.trim();
  if (candidate) {
    try {
      return new URL(`https://${candidate}`).hostname;
    } catch {
      return candidate.replace(/:\d+$/, '');
    }
  }
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) {
    try {
      return new URL(configured).hostname;
    } catch {
      // Fall through to default production scheme.
    }
  }
  return 'try.puppyone.ai';
}

async function resolveDesktopReturnUrl(): Promise<string> {
  const requestHeaders = await headers();
  const hostname = resolveRequestHostname(
    requestHeaders.get('x-forwarded-host') ?? requestHeaders.get('host')
  );
  return `${desktopSchemeForHost(hostname)}://open`;
}

function firstParam(value?: string | string[]): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function isTruthyFlag(value?: string | string[]): boolean {
  const normalized = firstParam(value)?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

function resolveReturnState(params: ReturnSearchParams): ReturnState {
  if (isTruthyFlag(params.cancelled) || isTruthyFlag(params.canceled)) {
    return 'cancelled';
  }
  if (isTruthyFlag(params.success)) {
    return 'success';
  }
  return 'portal';
}

const RETURN_COPY: Record<ReturnState, { heading: string; description: string; detail: string }> = {
  success: {
    heading: 'Return to PuppyOne',
    description:
      'Your payment is being confirmed. Open PuppyOne Desktop to see your updated Space plan and billing status.',
    detail: 'Billing changes appear automatically after payment confirmation completes.',
  },
  cancelled: {
    heading: 'Checkout cancelled',
    description:
      'No charge was made. Return to PuppyOne Desktop whenever you are ready to review or update your plan.',
    detail: 'Your existing Space plan and allowances remain unchanged.',
  },
  portal: {
    heading: 'Return to PuppyOne',
    description:
      'Your billing update is being processed. Open PuppyOne Desktop to refresh your Space plan and billing details.',
    detail: 'Changes saved in the billing portal appear automatically once confirmed.',
  },
};

export default async function BillingReturnPage({
  searchParams,
}: {
  searchParams?: Promise<ReturnSearchParams>;
}) {
  const resolved = (await searchParams) ?? {};
  const copy = RETURN_COPY[resolveReturnState(resolved)];
  const desktopReturnUrl = await resolveDesktopReturnUrl();

  return (
    <main className="min-h-screen flex items-center justify-center bg-[var(--po-surface-canvas)] px-6 text-[var(--po-text)]">
      <section className="w-full max-w-md space-y-5 text-center">
        <div className="space-y-3">
          <h1 className="text-2xl font-semibold">{copy.heading}</h1>
          <p className="text-sm leading-6 text-[var(--po-text-muted)]">{copy.description}</p>
          <p className="text-xs leading-5 text-[var(--po-text-subtle)]">{copy.detail}</p>
        </div>
        <div className="space-y-3 pt-1">
          <a
            href={desktopReturnUrl}
            className="inline-flex h-10 w-full items-center justify-center rounded-md bg-[var(--po-text)] px-4 text-sm font-semibold text-[var(--po-text-inverse)] no-underline transition-opacity hover:opacity-90"
          >
            Open PuppyOne Desktop
          </a>
          <div>
            <Link
              href="/billing"
              className="text-xs text-[var(--po-text-muted)] underline-offset-4 transition-colors hover:text-[var(--po-text)] hover:underline"
            >
              Signed in on web? View billing status
            </Link>
          </div>
        </div>
      </section>
    </main>
  );
}
