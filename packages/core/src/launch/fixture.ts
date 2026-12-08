import type { TestInfo } from '../runner/types.js';
import type { App } from './app.js';
import { launch } from './launch.js';

/**
 * The fixtures the default `test` provides.
 *
 * @example
 * ```ts
 * import type { BuiltinFixtures } from '@prismtest/core';
 *
 * type TheApp = BuiltinFixtures['app'];
 * ```
 */
export interface BuiltinFixtures {
  /**
   * A fresh app for each test that asks for it, launched from the `use`
   * section of `prism.config.ts` and closed after the test (launch.md §4).
   */
  readonly app: App;
}

/**
 * The `app` fixture: test-scoped, launched with the test's `signal` so a
 * test timeout also stops a hanging launch, and closed in teardown even
 * when the test failed.
 */
export async function appFixture(
  _fixtures: object,
  use: (app: App) => Promise<void>,
  testInfo: TestInfo,
): Promise<void> {
  const app = await launch({ signal: testInfo.signal });
  try {
    await use(app);
  } finally {
    await app.close();
  }
}
