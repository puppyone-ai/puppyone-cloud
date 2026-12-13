import { getRequestConfig } from 'next-intl/server';

/**
 * Aligns `<html lang>` with the loaded message bundle (`en`) so SSR HTML never
 * declares `lang="zh-CN"` while serving English messages. Runtime ADE bilingual
 * labels are switched cleanly via `features/ade/i18n.ts`.
 */
export default getRequestConfig(async ({ requestLocale }) => {
  // Consume requestLocale so Next.js treats app routes as request-time dynamic
  // while keeping `<html lang>` aligned with the loaded `en` message bundle.
  await requestLocale;
  return {
    locale: 'en',
    messages: (await import('../messages/en.json')).default,
  };
});
