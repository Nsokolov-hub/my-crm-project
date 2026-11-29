import { defineConfig, devices } from '@playwright/test';

const origin = process.env.CRM_E2E_ORIGIN || 'http://127.0.0.1:4173';
const chrome = process.env.CRM_E2E_CHROMIUM;
const chromiumOptions = chrome ? { executablePath: chrome } : undefined;

export default defineConfig({
  testDir: './e2e',
  timeout: 30000,
  retries: 0,
  workers: 1, // Release-switch scenarios share a single origin and bundle pointer.
  use: {
    baseURL: origin,
    headless: true,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'mobile-chromium', use: { ...devices['Pixel 7'], launchOptions: chromiumOptions } },
    { name: 'mobile-webkit', use: { ...devices['iPhone 13'] } },
    {
      name: 'desktop-chromium',
      use: { ...devices['Desktop Chrome'], launchOptions: chromiumOptions },
    },
    { name: 'desktop-webkit', use: { ...devices['Desktop Safari'] } },
  ],
  webServer: {
    command: 'node e2e/serve-production.mjs',
    url: origin,
    reuseExistingServer: true,
    timeout: 10000,
  },
});
