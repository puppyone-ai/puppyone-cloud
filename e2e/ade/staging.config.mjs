import { defineConfig } from '@playwright/test';
import { stagingSpecs } from './verify-staging.mjs';

const executablePath = process.env.PUPPYONE_TEST_CHROMIUM_BIN?.trim() || undefined;
const spec = process.env.ADE_E2E_SPEC || 'all';
const locked = 'screen-locked.smoke.mjs';
if (spec !== 'all' && spec !== locked && !Object.hasOwn(stagingSpecs, spec)) {
  throw new Error('Unknown ADE staging spec');
}

export default defineConfig({
  testDir: '.',
  testMatch: spec === 'all' ? Object.keys(stagingSpecs) : [spec],
  forbidOnly: true,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: {
    timeout: 30_000,
  },
  outputDir: '../results/ade',
  reporter: process.argv.includes('--list') ? [['list']] : [['list'], ['./verify-staging.mjs']],
  use: {
    headless: true,
    locale: 'en-US',
    viewport: { width: 1440, height: 900 },
    // Traces contain authenticated network traffic and password input.
    trace: 'off',
    screenshot: 'off',
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
});
