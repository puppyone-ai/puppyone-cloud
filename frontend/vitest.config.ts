import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@\//, replacement: fileURLToPath(new URL('./', import.meta.url)) },
      {
        find: /^@puppyone\/localization(\/.*)?$/,
        replacement: fileURLToPath(new URL('./packages/desktop-ui/src/lib/localization', import.meta.url)) + '$1',
      },
      {
        find: '@puppyone/shared-ui/markdown-presentation-preview',
        replacement: fileURLToPath(
          new URL('./packages/desktop-ui/src/shared-ui/editor/markdown/MarkdownPresentationPreview.tsx', import.meta.url),
        ),
      },
      {
        find: /^@puppyone\/shared-ui$/,
        replacement: fileURLToPath(new URL('./packages/desktop-ui/src/shared-ui/index.ts', import.meta.url)),
      },
    ],
  },
  oxc: { jsx: { runtime: 'automatic' } },
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.{ts,tsx}', 'features/**/*.test.{ts,tsx}'],
    setupFiles: ['./tests/setup.ts'],
    restoreMocks: true,
    clearMocks: true,
  },
});
