import { defineConfig } from '@playwright/test';

/**
 * Outlet hub tests. They take over the DEMO outlet (it becomes view-only in the browser POS),
 * so they run on their own, after the other acceptance and browser tests.
 */
export default defineConfig({
  testDir: '.',
  outputDir: '../../test-results/hub-artifacts',
  testMatch: ['hub/**/*.spec.ts', 'hub-sync/**/*.spec.ts'],
  globalSetup: './hub-setup.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 120_000,
  reporter: process.env.CI ? [['line'], ['junit', { outputFile: '../../test-results/hub-junit.xml' }]] : 'line',
  use: { baseURL: `http://localhost:${process.env.PORT ?? 3000}` },
});
