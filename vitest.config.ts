import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/e2e/**', '**/node_modules/**'],
    testTimeout: 120_000,
    hookTimeout: 240_000,
    maxWorkers: 3,
    expect: { poll: { timeout: 15_000 } }, // a condition that holds is seen at once anyway
  },
});
