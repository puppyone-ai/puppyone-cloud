import { headers } from 'next/headers';
import { desktopSchemeForHost } from '@/features/chat-apps/desktop-link';

type AgentReturnSearchParams = {
  cancelled?: string | string[];
  canceled?: string | string[];
};

function firstParam(value?: string | string[]): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function isTruthyFlag(value?: string | string[]): boolean {
  const normalized = firstParam(value)?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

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

export default async function AgentPaymentReturn({
  searchParams,
}: {
  searchParams?: Promise<AgentReturnSearchParams>;
}) {
  const resolved = (await searchParams) ?? {};
  const cancelled = isTruthyFlag(resolved.cancelled) || isTruthyFlag(resolved.canceled);
  const requestHeaders = await headers();
  const hostname = resolveRequestHostname(
    requestHeaders.get('x-forwarded-host') ?? requestHeaders.get('host')
  );
  const desktopReturnUrl = `${desktopSchemeForHost(hostname)}://open`;

  return (
    <main className="min-h-screen flex items-center justify-center bg-[var(--po-surface-canvas)] px-6 text-[var(--po-text)]">
      <section className="w-full max-w-md space-y-5 text-center">
        <div className="space-y-3">
          <h1 className="text-2xl font-semibold">
            {cancelled ? 'Checkout cancelled' : 'Return to PuppyOne'}
          </h1>
          <p className="text-sm leading-6 text-[var(--po-text-muted)]">
            {cancelled
              ? 'No charge was made. Return to PuppyOne Desktop whenever you are ready to add Agent credits.'
              : 'Your payment is being confirmed. Open the desktop app and refresh your Agent balance.'}
          </p>
          <p className="text-xs leading-5 text-[var(--po-text-subtle)]">
            {cancelled
              ? 'Your existing Agent credit balance remains unchanged.'
              : 'Credit appears after payment confirmation. You can then continue your local conversation.'}
          </p>
        </div>
        <div className="pt-1">
          <a
            href={desktopReturnUrl}
            className="inline-flex h-10 w-full items-center justify-center rounded-md bg-[var(--po-text)] px-4 text-sm font-semibold text-[var(--po-text-inverse)] no-underline transition-opacity hover:opacity-90"
          >
            Open PuppyOne Desktop
          </a>
        </div>
      </section>
    </main>
  );
}
