import type { ReactNode } from 'react';
export function useTheme() { return { theme: 'dark', resolvedTheme: 'dark', systemTheme: 'dark', setTheme() {}, themes: ['dark'] }; }
export function ThemeProvider({ children }: { children: ReactNode }) { return <>{children}</>; }
