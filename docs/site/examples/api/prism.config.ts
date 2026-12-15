// prism.config.ts
import { defineConfig } from 'prismtest';

export default defineConfig({
  use: {
    api: { baseUrl: 'http://localhost:3000/api', timeoutMs: 10_000 },
  },
  secrets: [process.env.API_TOKEN],
});
