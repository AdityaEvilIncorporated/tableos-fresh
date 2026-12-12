import { defineConfig } from '@playwright/test';

/** API-level acceptance tests per task, run against a started, seeded app (see README). */
export default defineConfig({
  testDir: '.',
  outputDir: '../../test-results/acceptance-artifacts',
  testMatch: '**/*.spec.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  reporter: process.env.CI ? [['line'], ['junit', { outputFile: '../../test-results/acceptance-junit.xml' }]] : 'line',
  use: { baseURL: `http://localhost:${process.env.PORT ?? 3000}` },
});
