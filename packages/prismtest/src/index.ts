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
 * import { test } from 'prismtest';
 *
 * test.describe('cart @smoke', () => {
 *   test('starts empty', () => {
 *     const cart: string[] = [];
 *     if (cart.length !== 0) throw new Error('cart is not empty');
 *   });
 * });
 * ```
 *
 * @packageDocumentation
 */

export {
  PrismAssertionError,
  PrismError,
  by,
  expect,
  formatTestError,
  isPrismError,
  registerSecret,
  runTests,
  test,
} from '@prismtest/core';
export type {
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
