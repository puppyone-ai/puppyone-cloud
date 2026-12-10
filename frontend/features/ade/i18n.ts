'use client';

/**
 * ADE View strings in English and Simplified Chinese. Wording follows the
 * desktop catalogs (`puppy-one-rust/assets/native-locales/{en,zh-Hans}.json`)
 * wherever the desktop has the same sentence, so both apps read alike.
 *
 * `t(key, params)` fills `{name}` placeholders. Computer names go through
 * {@link cjkSpaced} first: Chinese templates write `{computer}` without
 * spaces and Latin names get one on each side (`在 Trash can 上`).
 */
import { useCallback, useSyncExternalStore } from 'react';
import {
  getWorkspacePreferences,
  resolveAdeLanguage,
  useWorkspacePreferences,
  type AdeLanguage,
  type ResolvedAdeLanguage,
} from '@/lib/workspacePreferences';
import { ADE_EN, ADE_ZH, type AdeMessageKey } from './i18nCatalog';

export type { AdeMessageKey } from './i18nCatalog';
export { resolveAdeLanguage, type ResolvedAdeLanguage } from '@/lib/workspacePreferences';

function browserLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return [];
  return navigator.languages?.length ? navigator.languages : [navigator.language];
}

const WIDE = /[　-ヿ㐀-䶿一-鿿가-힯豈-﫿＀-￯]/;

/** Desktop `localization::cjk_spaced`. */
export function cjkSpaced(name: string, lang: ResolvedAdeLanguage): string {
  const trimmed = name.trim();
  if (lang !== 'zh' || !trimmed) return trimmed;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  return `${WIDE.test(first) ? '' : ' '}${trimmed}${WIDE.test(last) ? '' : ' '}`;
}

export type AdeParams = Record<string, string | number>;

export function translateAde(lang: ResolvedAdeLanguage, key: AdeMessageKey, params?: AdeParams): string {
  const template = (lang === 'zh' ? ADE_ZH[key] : undefined) ?? ADE_EN[key];
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    if (value === undefined) return match;
    return name === 'computer' ? cjkSpaced(String(value), lang) : String(value);
  });
}

const subscribeLanguages = (listener: () => void) => {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener('languagechange', listener);
  return () => window.removeEventListener('languagechange', listener);
};
const languagesKey = () => browserLanguages().join(',');

export function useAdeI18n() {
  const { adeLanguage } = useWorkspacePreferences();
  const languages = useSyncExternalStore(subscribeLanguages, languagesKey, () => '');
  const lang = resolveAdeLanguage(adeLanguage, languages ? languages.split(',') : []);
  const t = useCallback((key: AdeMessageKey, params?: AdeParams) => translateAde(lang, key, params), [lang]);
  return { lang, t };
}

/** The current language outside React (stores, toasts). */
export function currentAdeLanguage(preference: AdeLanguage): ResolvedAdeLanguage {
  return resolveAdeLanguage(preference);
}

/** `t` outside React: stores, toasts and helpers read the language when they speak. */
export function adeT(key: AdeMessageKey, params?: AdeParams): string {
  return translateAde(currentAdeLanguage(getWorkspacePreferences().adeLanguage), key, params);
}
