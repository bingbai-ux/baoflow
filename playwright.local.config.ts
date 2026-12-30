import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests/local',
  workers: 1,
  timeout: 180000,
  outputDir: 'test-results/local',
  use: {
    baseURL: 'http://127.0.0.1:3200',
    locale: 'ja-JP',
    headless: true,
    actionTimeout: 20000,
    channel: 'chrome',
    trace: 'off',
    video: 'off',
    screenshot: 'off',
    launchOptions: {
      args: [
        '--disable-background-networking',
        '--disable-component-update',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      ],
    },
  },
  webServer: {
    command: process.env.BAO_TEST_BUILT==='1'
      ? 'npm run start -- --hostname 127.0.0.1 --port 3200'
      : 'npm run dev -- --hostname 127.0.0.1 --port 3200',
    url: 'http://127.0.0.1:3200/login',
    reuseExistingServer: false,
    timeout: 120000,
  },
})
