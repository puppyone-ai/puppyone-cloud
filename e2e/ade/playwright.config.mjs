import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: ['chat-layout.spec.mjs', 'reliability.spec.mjs'],
  use: { baseURL: 'http://127.0.0.1:4182', screenshot: 'only-on-failure' },
  webServer: {
    cwd: '../../frontend',
    command: 'node node_modules/vite/bin/vite.js --config tests/browser/ade.vite.config.ts',
    url: 'http://127.0.0.1:4182/tests/browser/ade.html',
    reuseExistingServer: !process.env.CI,
  },
});
