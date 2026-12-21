import type { ReactNode } from 'react';
const session = { access_token: 'prototype', user: { id: 'u1', email: 'guanqun.real@gmail.com', user_metadata: { name: 'Guanqun' } } };
const value = { session, userId: 'u1', isAuthReady: true, authError: null, availableProviders: [], loginIntent: null, supabase: null,
  signOut: async () => {}, signInWithPassword: async () => {}, signInWithOAuth: async () => {} };
export function useAuth() { return value as any; }
export function SupabaseAuthProvider({ children }: { children: ReactNode }) { return <>{children}</>; }
