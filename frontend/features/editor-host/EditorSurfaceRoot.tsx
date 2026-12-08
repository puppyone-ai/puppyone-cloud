'use client';

/**
 * The boundary a Desktop editor needs on the web: an appearance root that the
 * vendored token layer themes (`[data-po-appearance-root]`, `.dark`), the Desktop
 * strings in the page's language, and a revision that makes editors remeasure
 * when the theme changes.
 */
import type { ReactNode } from 'react';
import { EditorAppearanceProvider } from '@puppyone/shared-ui';
import type { ResolvedAdeLanguage } from '@/lib/workspacePreferences';
import { DesktopUiLocalization } from './localization';

export function EditorSurfaceRoot({
  dark,
  lang,
  className,
  children,
}: {
  dark: boolean;
  lang: ResolvedAdeLanguage;
  className?: string;
  children: ReactNode;
}) {
  const classes = ['po-editor-surface-root', dark ? 'dark' : null, className].filter(Boolean).join(' ');
  return (
    <div data-po-appearance-root="true" data-theme-mode={dark ? 'dark' : 'light'} className={classes}>
      <DesktopUiLocalization lang={lang}>
        <EditorAppearanceProvider revision={dark ? 'dark' : 'light'}>{children}</EditorAppearanceProvider>
      </DesktopUiLocalization>
    </div>
  );
}
