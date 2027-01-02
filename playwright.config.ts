import { defineConfig, devices } from '@playwright/test';

// Another port lets two checkouts run their tests at the same time.
const port = Number(process.env.FLEET_TEST_PORT ?? 4173);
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
    // antd gives every element the same id when NODE_ENV is `test`, and what is shipped is built for production.
    command: 'NODE_ENV=production pnpm build && tsx tests/end-to-end/startWithSampleData.ts',
    url: `http://127.0.0.1:${port}/healthz`,
    env: {
      NODE_ENV: 'test',
      FLEET_PORT: String(port),
      FLEET_OWNER_LOGINS: login,
      FLEET_DEVELOPMENT_LOGIN: login,
      FLEET_DATA_DIRECTORY: 'test-results/.data',
      FLEET_SOCKET_DIRECTORY: 'test-results/.data',
    },
  },
});
