'use client';

import * as React from 'react';
import { ThemeProvider as NextThemesProvider } from 'next-themes';
import type { ThemeProviderProps } from 'next-themes';

export function ThemeProvider({ children, ...props }: ThemeProviderProps) {
  return (
    <NextThemesProvider
      // `.dark` for the web's own CSS; `data-initial-theme` is how the Desktop
      // token layer themes the document root (`:root[data-initial-theme="dark"]`).
      attribute={['class', 'data-initial-theme']}
      defaultTheme="system"
      enableSystem
      enableColorScheme
      disableTransitionOnChange
      {...props}
    >
      {children}
    </NextThemesProvider>
  );
}

