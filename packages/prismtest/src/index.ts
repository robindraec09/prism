/**
 * `prismtest`: the Prism package you install. It provides the `prism` CLI
 * (`prism test`, `prism doctor`) and the public API for writing tests and
 * config files. Driver and plugin authors use `@prismtest/core` directly.
 *
 * The re-export list is deliberately small and explicit; see
 * `docs/design/cli.md` §1.
 *
 * @example
 * ```ts
 * // tests/cart.test.ts, run with: npx prism test
 * // prism.config.ts: export default defineConfig({ use: { platform: 'web', baseUrl: 'http://localhost:3000' } });
 * import { by, expect, test } from 'prismtest';
 *
 * test.describe('cart @smoke', () => {
 *   test('starts empty', async ({ app }) => {
 *     await app.navigate('/cart');
 *     await expect(app.find(by.text('Your cart is empty'))).toBeVisible();
 *   });
 * });
 * ```
 *
 * Importing `prismtest` registers its bundled drivers (`web`, `chromium`,
 * `android`) for `launch()`; their packages load only when a test launches.
 *
 * @packageDocumentation
 */

import { apiFixtures, type ApiFixtures } from '@prismtest/api';
import { test as coreTest, type BuiltinFixtures, type TestType } from '@prismtest/core';

import { registerBundledDrivers } from './drivers.js';

registerBundledDrivers();

/**
 * Declares a test. Fixtures: `app` (a browser page or app, launched from the
 * config's `use`) and `api` (an HTTP client from `use.api`, with its own
 * cookie jar), each created only for tests that name it and closed after the
 * test. See core's `test` for `describe`, hooks, `only`, `skip` and `extend`.
 *
 * @example
 * ```ts
 * import { by, expect, test } from 'prismtest';
 *
 * test('order shows in the app', async ({ api, app }) => {
 *   const order = await api.post('/orders', { json: { sku: 'TSHIRT-M', qty: 2 } }).json<{ id: string }>();
 *   await app.navigate('/orders');
 *   await expect(app.find(by.text(order.id))).toBeVisible();
 * });
 * ```
 */
export const test: TestType<BuiltinFixtures & ApiFixtures, object> =
  coreTest.extend<ApiFixtures>(apiFixtures);

// One `expect` for locators (core) and HTTP responses (@prismtest/api).
export { expect } from '@prismtest/api';
export type { ApiClient, ApiConfig, ResponseAssertions } from '@prismtest/api';

export {
  PrismAssertionError,
  PrismError,
  by,
  formatTestError,
  isPrismError,
  launch,
  registerSecret,
  runTests,
} from '@prismtest/core';
export type {
  App,
  LaunchConfig,
  LaunchOptions,
  Locator,
  Reporter,
  RunConfig,
  RunResult,
  SessionCookie,
  SignInOptions,
  SignInSession,
  TestAttemptResult,
  TestCaseResult,
  TestDetails,
  TestInfo,
  TestType,
  WorkerInfo,
} from '@prismtest/core';

export { defineConfig } from './config.js';
export type { PrismConfig, ProjectConfig, ReporterSpec } from './config.js';
export { listReporter } from './list-reporter.js';
export type { ListReporterOptions } from './list-reporter.js';
