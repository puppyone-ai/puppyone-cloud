import { render, screen } from '@testing-library/react';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  server: vi.fn(),
  getUser: vi.fn(),
  headers: vi.fn(),
}));
vi.mock('@supabase/ssr', () => ({ createServerClient: mocks.server }));
vi.mock('next/headers', () => ({ headers: mocks.headers }));
vi.mock('@/lib/server-env', () => ({
  getRequestOrigin: () => 'https://web.example.test',
  getServerSupabaseUrl: () => 'https://auth.example.test',
  getPublicSupabaseUrl: () => 'https://auth.example.test',
  getSupabaseAnonKey: () => 'public-key',
  getServerApiBaseUrl: () => 'https://api.example.test',
}));

import AgentPaymentReturn from '@/app/agent/billing/return/page';
import BillingReturnPage from '@/app/billing/return/page';
import { middleware } from '@/middleware';

beforeEach(() => {
  mocks.getUser.mockResolvedValue({ data: { user: null } });
  mocks.server.mockReturnValue({ auth: { getUser: mocks.getUser } });
  mocks.headers.mockResolvedValue(new Headers({ host: 'try.puppyone.ai' }));
});

describe('/billing/return and /agent/billing/return middleware contract', () => {
  it.each([
    'https://web.example.test/billing/return',
    'https://web.example.test/billing/return?success=1',
    'https://web.example.test/billing/return?cancelled=1',
    'https://web.example.test/agent/billing/return',
    'https://web.example.test/agent/billing/return?cancelled=1',
  ])('allows unauthenticated access to %s without touching Supabase auth', async url => {
    const response = await middleware(new NextRequest(url));
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(mocks.server).not.toHaveBeenCalled();
  });

  it('keeps /billing protected for unauthenticated visitors', async () => {
    const response = await middleware(new NextRequest('https://web.example.test/billing'));
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      'https://web.example.test/login?redirect=%2Fbilling'
    );
  });
});

describe('BillingReturnPage', () => {
  it('renders checkout confirmation copy for ?success=1 with Desktop and Web links', async () => {
    render(await BillingReturnPage({ searchParams: Promise.resolve({ success: '1' }) }));

    expect(screen.getByRole('heading', { name: 'Return to PuppyOne' })).toBeTruthy();
    expect(screen.getByText(/Your payment is being confirmed/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open PuppyOne Desktop/i }).getAttribute('href')).toBe(
      'puppyone://open'
    );
    expect(screen.getByRole('link', { name: /View billing status/i }).getAttribute('href')).toBe(
      '/billing'
    );
  });

  it.each([
    ['qubits-try.puppyone.ai', 'puppyone-internal://open'],
    ['try.puppyone.ai', 'puppyone://open'],
    ['localhost:3000', 'puppyone-development://open'],
  ])('derives the Desktop return scheme for host %s -> %s', async (host, expectedHref) => {
    mocks.headers.mockResolvedValue(new Headers({ 'x-forwarded-host': host }));
    render(await BillingReturnPage({ searchParams: Promise.resolve({ success: '1' }) }));

    expect(screen.getByRole('link', { name: /Open PuppyOne Desktop/i }).getAttribute('href')).toBe(
      expectedHref
    );
  });

  it('renders cancellation copy for ?cancelled=1', async () => {
    render(await BillingReturnPage({ searchParams: Promise.resolve({ cancelled: '1' }) }));

    expect(screen.getByRole('heading', { name: 'Checkout cancelled' })).toBeTruthy();
    expect(screen.getByText(/No charge was made/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open PuppyOne Desktop/i }).getAttribute('href')).toBe(
      'puppyone://open'
    );
  });

  it('renders portal return copy by default', async () => {
    render(await BillingReturnPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByRole('heading', { name: 'Return to PuppyOne' })).toBeTruthy();
    expect(screen.getByText(/Your billing update is being processed/i)).toBeTruthy();
  });
});

describe('AgentPaymentReturn', () => {
  it('renders host-aware Desktop deep link on Qubits', async () => {
    mocks.headers.mockResolvedValue(new Headers({ host: 'qubits-try.puppyone.ai' }));
    render(await AgentPaymentReturn({ searchParams: Promise.resolve({}) }));

    expect(screen.getByRole('heading', { name: 'Return to PuppyOne' })).toBeTruthy();
    expect(screen.getByText(/refresh your Agent balance/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open PuppyOne Desktop/i }).getAttribute('href')).toBe(
      'puppyone-internal://open'
    );
  });

  it('renders cancellation copy for ?cancelled=1', async () => {
    render(await AgentPaymentReturn({ searchParams: Promise.resolve({ cancelled: '1' }) }));

    expect(screen.getByRole('heading', { name: 'Checkout cancelled' })).toBeTruthy();
    expect(screen.getByText(/No charge was made/i)).toBeTruthy();
  });
});
