import { parseArgs } from 'node:util';

import type { Shard } from '@prismtest/core';

import { CliError } from './errors.js';

/**
 * Names of the reporters built into the CLI (cli.md §3).
 *
 * @example
 * ```ts
 * import { BUILTIN_REPORTERS } from 'prismtest';
 *
 * BUILTIN_REPORTERS.includes('junit'); // true
 * ```
 */
export const BUILTIN_REPORTERS = ['list', 'junit', 'html'] as const;

/**
 * A reporter the CLI knows by name.
 *
 * @example
 * ```ts
 * import type { ReporterName } from 'prismtest';
 *
 * const name: ReporterName = 'junit';
 * ```
 */
export type ReporterName = (typeof BUILTIN_REPORTERS)[number];

/**
 * Areas `prism doctor --require` can make mandatory (cli.md §5).
 *
 * @example
 * ```ts
 * import { DOCTOR_AREAS } from 'prismtest';
 *
 * DOCTOR_AREAS; // ['web', 'android', 'ios']
 * ```
 */
export const DOCTOR_AREAS = ['web', 'android', 'ios'] as const;

/**
 * A platform area of `prism doctor`.
 *
 * @example
 * ```ts
 * import type { DoctorArea } from 'prismtest';
 *
 * const required: DoctorArea[] = ['web', 'android'];
 * ```
 */
export type DoctorArea = (typeof DOCTOR_AREAS)[number];

/**
 * What `prism test` was asked to do. Only the flags given are set, so they
 * can be merged over the config file.
 *
 * @example
 * ```ts
 * import { parseTestArgs } from 'prismtest';
 *
 * const args = parseTestArgs(['--workers', '2', '--shard', '1/3', 'cart']);
 * // { workers: 2, shard: { current: 1, total: 3 }, filters: ['cart'], help: false }
 * ```
 */
export interface TestArgs {
  /** `--config`: the config file, as given (relative to the current directory). */
  readonly config?: string;
  readonly workers?: number;
  readonly retries?: number;
  /** `--timeout`, in milliseconds. */
  readonly timeoutMs?: number;
  readonly shard?: Shard;
  /** `--reporter list,junit`: replaces the config's reporters. */
  readonly reporters?: readonly ReporterName[];
  /** `--forbid-only`: only ever `true`; absent means "use the config". */
  readonly forbidOnly?: true;
  /** Positional arguments: substrings of test file paths. */
  readonly filters: readonly string[];
  readonly help: boolean;
}

/**
 * What `prism doctor` was asked to do.
 *
 * @example
 * ```ts
 * import { parseDoctorArgs } from 'prismtest';
 *
 * parseDoctorArgs(['--json', '--require', 'web,android']);
 * // { json: true, require: ['web', 'android'], help: false }
 * ```
 */
export interface DoctorArgs {
  readonly json: boolean;
  readonly require: readonly DoctorArea[];
  readonly help: boolean;
}

/** Usage text of `prism test`. */
export const TEST_USAGE = `Usage: prism test [options] [filters...]

Runs the tests. Filters keep only the test files whose path (relative to testDir)
contains one of them, for example: prism test cart checkout/

Options:
  -c, --config <file>     Config file (default: prism.config.{ts,mts,cts,js,mjs,cjs}
                          in the current directory)
  -j, --workers <n>       Worker processes (default: half the CPUs)
      --retries <n>       Retries of a failed test (default: 0)
      --timeout <ms>      Time limit of each test phase, in ms; 0 means none (default: 30000)
      --shard <i/n>       Run shard i of n, for example 2/4
      --reporter <names>  Comma-separated list of list, junit, html (default: list).
                          Replaces the reporters of the config file
      --forbid-only       Fail if a test.only or describe.only is left in
                          (default: on when the CI environment variable is set)
  -h, --help              Show this help

Exit codes: 0 all tests passed (flaky tests count as passed), 1 tests failed,
2 usage or config error (including "no test files found").`;

/** Usage text of `prism doctor`. */
export const DOCTOR_USAGE = `Usage: prism doctor [options]

Checks Node.js, browsers, the Android SDK, adb and devices, Xcode and the package
manager, and prints how to fix what is missing. Makes no network calls.

Options:
      --json              Print the report as JSON
      --require <areas>   Comma-separated list of web, android, ios: anything not ok
                          in these areas fails the doctor (exit code 1)
  -h, --help              Show this help

Exit codes: 0 no check failed, 1 a check failed (an unsupported Node.js version,
or a required area that is not ready), 2 usage error.`;

/** Top-level usage text. */
export const MAIN_USAGE = `Usage: prism <command> [options]

Commands:
  test      Run tests
  doctor    Check this machine for what Prism needs

Options:
  -h, --help       Show help (prism <command> --help for a command)
  -v, --version    Show the version`;

/**
 * Parses the arguments of `prism test` (after the word `test`). Never reads
 * the environment or files.
 *
 * @param argv - Arguments after `test`.
 * @returns The flags that were given.
 * @throws {@link CliError} (`usage`) for unknown options, missing or invalid values.
 *
 * @example
 * ```ts
 * import { parseTestArgs } from 'prismtest';
 *
 * parseTestArgs(['--reporter', 'list,junit', '--retries', '2']).reporters; // ['list', 'junit']
 * ```
 */
export function parseTestArgs(argv: readonly string[]): TestArgs {
  const { values, positionals } = parse(argv, 'test', {
    config: { type: 'string', short: 'c' },
    workers: { type: 'string', short: 'j' },
    retries: { type: 'string' },
    timeout: { type: 'string' },
    shard: { type: 'string' },
    reporter: { type: 'string' },
    'forbid-only': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  });
  const str = (name: string): string | undefined => {
    const value = values[name];
    return typeof value === 'string' ? value : undefined;
  };
  const config = str('config');
  if (config === '') throw usage('Option --config needs a file path, but got an empty string.');
  const workers = wholeNumber('--workers', str('workers'), 1, 'Use --workers 1 to run files one after another.');
  const retries = wholeNumber('--retries', str('retries'), 0, 'Use --retries 0 for no retries.');
  const timeoutMs = wholeNumber('--timeout', str('timeout'), 0, 'Use --timeout 0 for no limit.');
  const shardText = str('shard');
  const reporterText = str('reporter');
  return {
    ...(config === undefined ? {} : { config }),
    ...(workers === undefined ? {} : { workers }),
    ...(retries === undefined ? {} : { retries }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(shardText === undefined ? {} : { shard: parseShard(shardText) }),
    ...(reporterText === undefined ? {} : { reporters: parseReporters(reporterText) }),
    ...(values['forbid-only'] === true ? { forbidOnly: true as const } : {}),
    filters: positionals,
    help: values['help'] === true,
  };
}

/**
 * Parses the arguments of `prism doctor` (after the word `doctor`).
 *
 * @param argv - Arguments after `doctor`.
 * @returns The options.
 * @throws {@link CliError} (`usage`) for unknown options or areas.
 *
 * @example
 * ```ts
 * import { parseDoctorArgs } from 'prismtest';
 *
 * parseDoctorArgs(['--require', 'android']).require; // ['android']
 * ```
 */
export function parseDoctorArgs(argv: readonly string[]): DoctorArgs {
  const { values, positionals } = parse(argv, 'doctor', {
    json: { type: 'boolean' },
    require: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  });
  if (positionals.length > 0) {
    throw usage(`prism doctor takes no arguments, but got "${positionals.join(' ')}".`, 'doctor');
  }
  const requireText = values['require'];
  const require: DoctorArea[] = [];
  if (typeof requireText === 'string') {
    for (const raw of requireText.split(',')) {
      const area = raw.trim();
      if (area === '') continue;
      if (!isOneOf(DOCTOR_AREAS, area)) {
        throw usage(
          `Option --require accepts ${DOCTOR_AREAS.join(', ')}, but got "${area}".`,
          'doctor',
        );
      }
      if (!require.includes(area)) require.push(area);
    }
    if (require.length === 0) {
      throw usage(`Option --require needs a list of areas, for example --require web,android.`, 'doctor');
    }
  }
  return { json: values['json'] === true, require, help: values['help'] === true };
}

/**
 * Parses `--shard i/n` (1-based).
 *
 * @example
 * ```ts
 * import { parseShard } from 'prismtest';
 *
 * parseShard('2/4'); // { current: 2, total: 4 }
 * ```
 */
export function parseShard(text: string): Shard {
  const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(text);
  const current = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (match === null || total < 1 || current < 1 || current > total) {
    throw usage(
      `Option --shard must be "i/n" with 1 <= i <= n, for example --shard 2/4, but got "${text}".`,
    );
  }
  return { current, total };
}

function parseReporters(text: string): ReporterName[] {
  const names: ReporterName[] = [];
  for (const raw of text.split(',')) {
    const name = raw.trim();
    if (name === '') continue;
    if (!isOneOf(BUILTIN_REPORTERS, name)) {
      throw usage(
        `Option --reporter accepts ${BUILTIN_REPORTERS.join(', ')} (comma-separated), but got "${name}". Custom reporters go in the config file.`,
      );
    }
    if (!names.includes(name)) names.push(name);
  }
  if (names.length === 0) {
    throw usage('Option --reporter needs at least one name, for example --reporter list,junit.');
  }
  return names;
}

function wholeNumber(
  flag: string,
  text: string | undefined,
  min: number,
  hint: string,
): number | undefined {
  if (text === undefined) return undefined;
  const value = Number(text.trim());
  if (!/^\s*\d+\s*$/.test(text) || !Number.isSafeInteger(value) || value < min) {
    throw usage(`Option ${flag} must be a whole number >= ${min}, but got "${text}". ${hint}`);
  }
  return value;
}

type Options = NonNullable<Parameters<typeof parseArgs>[0]>['options'];

function parse(
  argv: readonly string[],
  command: 'test' | 'doctor',
  options: Options,
): { values: Record<string, string | boolean | (string | boolean)[] | undefined>; positionals: string[] } {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      options,
      allowPositionals: true,
      strict: true,
    });
    return { values, positionals };
  } catch (error) {
    throw usage(describeParseError(error, command), command, error);
  }
}

function describeParseError(error: unknown, command: 'test' | 'doctor'): string {
  const code = (error as { code?: unknown }).code;
  const message = error instanceof Error ? error.message : String(error);
  // Node: "Unknown option '--grep'. To specify a positional argument starting with a '-', …"
  const option = /option '([^']+)'/i.exec(message)?.[1];
  if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' && option !== undefined) {
    const grep =
      command === 'test' && /^--grep/.test(option)
        ? ' Filtering by test title is not supported yet (planned as P0-08b); filter by file path with positional arguments, for example prism test cart.'
        : '';
    return `Unknown option ${option} for prism ${command}.${grep}`;
  }
  // Node: "Option '-j, --workers <value>' argument missing".
  if (
    code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' &&
    option !== undefined &&
    message.includes('argument missing')
  ) {
    return `Option ${option.replace(/^-\w, /, '').replace(/ <value>$/, '')} needs a value.`;
  }
  return message;
}

function usage(message: string, command: 'test' | 'doctor' = 'test', cause?: unknown): CliError {
  return new CliError('usage', `${message}\nRun "prism ${command} --help" for usage.`, {
    ...(cause === undefined ? {} : { cause }),
  });
}

function isOneOf<T extends string>(list: readonly T[], value: string): value is T {
  return (list as readonly string[]).includes(value);
}
