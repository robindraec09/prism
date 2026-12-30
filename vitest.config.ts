import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // Packages that depend on core test against its sources, so `pnpm test` does not need
      // `pnpm build` first (the package's `exports` point at dist/).
      '@prismtest/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      // prismtest re-exports the api fixture and `expect` (P0-25); perf (P0-26) runs on the HTTP
      // engine. perf's worker threads do not go through Vitest; tests give them their own hook
      // for the api and core sources (packages/perf/src/test-fixtures).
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
    include: [
      'packages/*/src/**/*.test.ts',
      'benchmarks/**/*.test.ts',
      'scripts/**/*.test.ts',
      // The reference apps' own tests (P1-48). The reference specs (tests/reference/web, …)
      // are not part of `pnpm test`.
      'tests/reference/apps/*/*.test.ts',
      // Docs site (P0-14): page and snippet checks, base URL handling.
      'docs/site/test/**/*.test.ts',
      // The reference apps' own unit tests (P1-47). The reference suite's specs (P1-50) are
      // not part of `pnpm test`.
      'tests/reference/apps/**/*.test.ts',
    ],
    environment: 'node',
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
  },
});
