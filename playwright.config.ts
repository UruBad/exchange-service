import { defineConfig } from '@playwright/test';

/** Browser tests over the full stack. The web app must be built first: npm run test:e2e. */
export default defineConfig({
  testDir: 'tests/e2e',
  outputDir: 'node_modules/.cache/playwright',
  reporter: 'list',
  workers: 1, // one stack: two databases, api, worker, emulator
  timeout: 60_000,
  expect: { timeout: 10_000 },
  use: {
    browserName: 'chromium',
    locale: 'ru-RU',
    // far from UTC, so that a local date and a UTC date differ
    timezoneId: 'Asia/Vladivostok',
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
  },
});
