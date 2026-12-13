import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // Packages that depend on core test against its sources, so `pnpm test` does not need
      // `pnpm build` first (the package's `exports` point at dist/).
      '@prismtest/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      // prismtest re-exports the api fixture and `expect` (P0-25).
      '@prismtest/api': fileURLToPath(new URL('./packages/api/src/index.ts', import.meta.url)),
      // prismtest (P0-08) imports these; `prism doctor` loads the drivers lazily.
      '@prismtest/web': fileURLToPath(new URL('./packages/web/src/index.ts', import.meta.url)),
      '@prismtest/android': fileURLToPath(
        new URL('./packages/android/src/index.ts', import.meta.url),
      ),
      '@prismtest/reporter-junit': fileURLToPath(
        new URL('./packages/reporter-junit/src/index.ts', import.meta.url),
      ),
      '@prismtest/reporter-html': fileURLToPath(
        new URL('./packages/reporter-html/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'benchmarks/**/*.test.ts'],
    environment: 'node',
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
  },
});
