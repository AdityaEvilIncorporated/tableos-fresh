import { defineConfig, devices } from '@playwright/test';

const port = process.env.PORT ?? '3000';

export default defineConfig({
  testDir: './tests/e2e',
  outputDir: 'test-results/e2e-artifacts',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  reporter: [['list'], ['junit', { outputFile: 'test-results/e2e-junit.xml' }]],
  use: {
    baseURL: `http://localhost:${port}`,
    trace: 'off',
  },
  webServer: {
    command: 'npm start',
    url: `http://127.0.0.1:${port}/health`,
    reuseExistingServer: true,
    timeout: 60_000,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
