import { defineConfig, devices } from '@playwright/test';

const port = 4173;
const login = 'owner@example.dev';
const phone = devices['Pixel 7'];

export default defineConfig({
  testDir: 'tests/end-to-end',
  forbidOnly: Boolean(process.env.CI),
  reporter: 'list',
  use: { baseURL: `http://127.0.0.1:${port}`, screenshot: 'only-on-failure' },
  projects: [
    { name: 'computer, light', use: { ...devices['Desktop Chrome'], colorScheme: 'light' } },
    { name: 'computer, dark', use: { ...devices['Desktop Chrome'], colorScheme: 'dark' } },
    { name: 'phone, light', use: { ...phone, colorScheme: 'light' } },
    { name: 'phone, dark', use: { ...phone, colorScheme: 'dark' } },
  ],
  webServer: {
    command: 'pnpm build && tsx tests/end-to-end/startWithSampleData.ts',
    url: `http://127.0.0.1:${port}/healthz`,
    env: {
      NODE_ENV: 'test',
      FLEET_PORT: String(port),
      FLEET_OWNER_LOGINS: login,
      FLEET_DEVELOPMENT_LOGIN: login,
      FLEET_DATA_DIRECTORY: 'test-results/.data',
    },
  },
});
