'use client';

/**
 * Desktop editor strings on the web. The vendored Desktop UI reads its words
 * through `@puppyone/localization`; this provider feeds it the Desktop catalogs
 * (`packages/desktop-ui/locales`) in the language the web already speaks, so an
 * editor never shows a different language from the page around it.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  mergeCatalogNamespaces,
  type AppLocale,
  type LocaleCatalog,
  type LocaleState,
} from '@puppyone/localization/core';
import {
  LocalizationProvider,
  type LocaleCatalogBundle,
  type LocaleClient,
} from '@puppyone/localization/react';
import type { ResolvedAdeLanguage } from '@/lib/workspacePreferences';

type WebEditorLocale = Extract<AppLocale, 'en' | 'zh-Hans'>;

const catalogLoaders: Record<WebEditorLocale, () => Promise<LocaleCatalog>> = {
  en: async () => {
    const [common, editor, sharedUi, workspace] = await Promise.all([
      import('@/packages/desktop-ui/locales/renderer/en/common.json'),
      import('@/packages/desktop-ui/locales/renderer/en/editor.json'),
      import('@/packages/desktop-ui/locales/renderer/en/shared-ui.json'),
      import('@/packages/desktop-ui/locales/renderer/en/workspace.json'),
    ]);
    return mergeCatalogNamespaces({
      common: common.default,
      editor: editor.default,
      'shared-ui': sharedUi.default,
      workspace: workspace.default,
    });
  },
  'zh-Hans': async () => {
    const [common, editor, sharedUi, workspace] = await Promise.all([
      import('@/packages/desktop-ui/locales/renderer/zh-Hans/common.json'),
      import('@/packages/desktop-ui/locales/renderer/zh-Hans/editor.json'),
      import('@/packages/desktop-ui/locales/renderer/zh-Hans/shared-ui.json'),
      import('@/packages/desktop-ui/locales/renderer/zh-Hans/workspace.json'),
    ]);
    return mergeCatalogNamespaces({
      common: common.default,
      editor: editor.default,
      'shared-ui': sharedUi.default,
      workspace: workspace.default,
    });
  },
};

const catalogs = new Map<WebEditorLocale, Promise<LocaleCatalog>>();

function loadCatalog(locale: WebEditorLocale): Promise<LocaleCatalog> {
  let pending = catalogs.get(locale);
  if (!pending) {
    pending = catalogLoaders[locale]().catch(error => {
      catalogs.delete(locale);
      throw error;
    });
    catalogs.set(locale, pending);
  }
  return pending;
}

async function loadBundle(locale: AppLocale): Promise<LocaleCatalogBundle> {
  const webLocale: WebEditorLocale = locale === 'zh-Hans' ? 'zh-Hans' : 'en';
  const catalog = await loadCatalog(webLocale);
  const fallbackCatalog = webLocale === 'en' ? catalog : await loadCatalog('en');
  return Object.freeze({ catalog, fallbackCatalog });
}

export function editorLocaleFor(lang: ResolvedAdeLanguage): WebEditorLocale {
  return lang === 'zh' ? 'zh-Hans' : 'en';
}

function localeState(locale: WebEditorLocale): LocaleState {
  return Object.freeze({
    preference: locale,
    locale,
    direction: 'ltr',
    systemLanguages: typeof navigator === 'undefined' ? [] : [...(navigator.languages ?? [navigator.language])],
  });
}

/** The web language is chosen in web settings; editors only follow it. */
function createWebLocaleClient(initial: LocaleState) {
  let state = initial;
  const listeners = new Set<(state: LocaleState) => void>();
  const client: LocaleClient = {
    setLanguagePreference: async () => state,
    onLocaleChanged: callback => {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
  };
  return {
    client,
    publish(next: LocaleState) {
      if (next.locale === state.locale) return;
      state = next;
      for (const listener of listeners) listener(next);
    },
  };
}

type Booted = Readonly<{ state: LocaleState; bundle: LocaleCatalogBundle }>;

/**
 * Renders `children` once the catalogs for `lang` are loaded (nothing before),
 * then switches language in place when `lang` changes.
 */
export function DesktopUiLocalization({ lang, children }: { lang: ResolvedAdeLanguage; children: ReactNode }) {
  const locale = editorLocaleFor(lang);
  const [booted, setBooted] = useState<Booted | null>(null);
  const [failed, setFailed] = useState<Error | null>(null);
  const bootLocale = useRef(locale);
  const web = useMemo(() => createWebLocaleClient(localeState(bootLocale.current)), []);

  useEffect(() => {
    let cancelled = false;
    void loadBundle(bootLocale.current).then(
      bundle => {
        if (!cancelled) setBooted({ state: localeState(bootLocale.current), bundle });
      },
      error => {
        if (!cancelled) setFailed(error instanceof Error ? error : new Error(String(error)));
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // Language changes reach the provider only after it has subscribed.
  useEffect(() => {
    if (booted) web.publish(localeState(locale));
  }, [booted, locale, web]);

  if (failed) throw failed;
  if (!booted) return null;
  return (
    <LocalizationProvider
      initialState={booted.state}
      initialCatalog={booted.bundle.catalog}
      fallbackCatalog={booted.bundle.fallbackCatalog}
      loadCatalog={loadBundle}
      client={web.client}
    >
      {children}
    </LocalizationProvider>
  );
}
