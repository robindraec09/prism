import { defineConfig } from 'vitest/config';

import base from './vitest.config.js';

/**
 * Unit-test coverage of `@prismtest/core` (P0-17, PRD quality: "≥ 85% unit coverage on core").
 * Run with `pnpm test:coverage`; see docs/design/tooling.md, "Coverage".
 *
 * Only core's own tests run here. Other packages' tests import core's sources too (through the
 * `@prismtest/core` alias), so running them would count core code as covered by, for example, a
 * web driver test. This config replaces `include` instead of using `mergeConfig`, which would
 * concatenate it with the base config's list.
 */
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['packages/core/src/**/*.test.ts'],
    coverage: {
      enabled: true,
      provider: 'v8',
      // Write the report even when a test fails, so CI's artifact exists in the run that needs it.
      reportOnFailure: true,
      // Every source file of core, also files no test imports (they count as uncovered).
      include: ['packages/core/src/**/*.ts'],
      exclude: [
        // The tests themselves.
        'packages/core/src/**/*.test.ts',
        // Test utilities shared by tests (fakes, fixtures); never part of the build.
        'packages/core/src/**/*.test-helper.ts',
      ],
      reporter: ['text', 'json-summary', 'html'],
      reportsDirectory: 'coverage/core',
      // The PRD names no metric. Lines and statements are enforced; branches and functions
      // are reported but do not fail the run (tooling.md, "Coverage"; a human to confirm).
      thresholds: {
        lines: 85,
        statements: 85,
      },
    },
  },
});
