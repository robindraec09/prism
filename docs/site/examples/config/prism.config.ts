// prism.config.ts
import { defineConfig } from 'prismtest';

export default defineConfig({
  testDir: 'tests', // relative to this file
  testMatch: '**/*.test.ts',
  workers: 4,
  retries: process.env.CI ? 2 : 0,
  timeoutMs: 30_000, // each test phase
  actionTimeoutMs: 10_000, // auto-wait of each action
  expectTimeoutMs: 5_000, // retrying assertions
  grep: /@smoke/,
  reporters: ['list', ['junit', { outputFile: 'test-results/junit.xml' }], 'html'],
  secrets: [process.env.API_TOKEN], // masked as *** in every report
  use: {
    platform: 'web',
    headless: !process.env.HEADED,
    baseUrl: 'http://localhost:3000',
    viewport: { width: 1280, height: 800 }, // a Chromium driver option
    api: { baseUrl: 'http://localhost:3000/api' },
  },
});
