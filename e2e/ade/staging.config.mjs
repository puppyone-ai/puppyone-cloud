import { defineConfig } from '@playwright/test';

const executablePath = process.env.PUPPYONE_TEST_CHROMIUM_BIN?.trim() || undefined;
const reportFile = process.env.ADE_E2E_REPORT?.trim() || undefined;

export default defineConfig({
  testDir: '.',
  testMatch: ['shell.spec.mjs', 'files.spec.mjs', 'chat.spec.mjs', 'screen.spec.mjs', 'ime.spec.mjs'],
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: {
    timeout: 30_000,
  },
  outputDir: '../results/ade',
  reporter: reportFile ? [['list'], ['json', { outputFile: reportFile }]] : [['list']],
  use: {
    headless: true,
    locale: 'en-US',
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
});
