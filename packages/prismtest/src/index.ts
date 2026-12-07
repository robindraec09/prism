/**
 * `prismtest`: the package users install. It provides the `prism` CLI
 * (`prism test`, `prism doctor`) and re-exports the whole public API of
 * `@prismtest/core`, so tests import everything from one place:
 *
 * ```ts
 * import { test, expect, by } from 'prismtest';
 * ```
 *
 * It also exports what the CLI is built from: `defineConfig` and the config
 * types for `prism.config.ts`, the console reporter, and the doctor. Reporters
 * are named in the config (`reporters: ['list', 'junit']`) or imported from
 * their own packages (`@prismtest/reporter-junit`). See `docs/design/cli.md`.
 *
 * @packageDocumentation
 */

export * from '@prismtest/core';

export {
  BUILTIN_REPORTERS,
  DOCTOR_AREAS,
  parseDoctorArgs,
  parseShard,
  parseTestArgs,
} from './args.js';
export type { DoctorArea, DoctorArgs, ReporterName, TestArgs } from './args.js';
export {
  CONFIG_FILE_NAMES,
  defineConfig,
  findConfigFile,
  loadConfig,
  mergeRunConfig,
  validateConfig,
} from './config.js';
export type { LoadConfigOptions, LoadedConfig, PrismConfig, ReporterSpec } from './config.js';
export {
  DOCTOR_COMMAND_TIMEOUT_MS,
  formatDoctorReport,
  runDoctor,
  satisfiesRange,
} from './doctor.js';
export type {
  CheckStatus,
  CommandResult,
  DoctorCheck,
  DoctorOptions,
  DoctorProbes,
  DoctorReport,
} from './doctor.js';
export { CliError, isCliError } from './errors.js';
export { listReporter } from './list-reporter.js';
export type { ListReporterOptions, TextSink } from './list-reporter.js';
export { EXIT_CODES, exitCodeFor, runCli } from './main.js';
export type { CliIO } from './main.js';
export { HTML_REPORTER_PACKAGE, createReporters } from './reporters.js';
export type { CreateReportersOptions } from './reporters.js';
