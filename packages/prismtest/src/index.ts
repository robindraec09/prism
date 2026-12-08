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

import { registerBundledDrivers } from './drivers.js';

registerBundledDrivers();

export {
  PrismAssertionError,
  PrismError,
  by,
  expect,
  formatTestError,
  isPrismError,
  launch,
  registerSecret,
  runTests,
  test,
} from '@prismtest/core';
export type {
  App,
  LaunchConfig,
  LaunchOptions,
  Locator,
  Reporter,
  RunConfig,
  RunResult,
  TestAttemptResult,
  TestCaseResult,
  TestDetails,
  TestInfo,
  TestType,
  WorkerInfo,
} from '@prismtest/core';

export { defineConfig } from './config.js';
export type { PrismConfig, ReporterSpec } from './config.js';
export { listReporter } from './list-reporter.js';
export type { ListReporterOptions } from './list-reporter.js';
