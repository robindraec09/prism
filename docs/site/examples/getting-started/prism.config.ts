// prism.config.ts
import { defineConfig } from 'prismtest';

export default defineConfig({
  testDir: 'tests',
  use: { platform: 'web', headless: true, baseUrl: 'http://localhost:3000' },
});
