import { parseArgs, type ParseArgsConfig } from 'node:util';

import type { Shard } from '@prismtest/core';

import { UsageError, didYouMean } from './errors.js';

/** Groups of `prism doctor` checks. `node` is always required. */
export const DOCTOR_GROUPS = ['node', 'web', 'android', 'ios'] as const;

/**
 * A group of `prism doctor` checks.
 *
 * @example
 * ```ts
 * const group: DoctorGroup = 'android';
 * ```
 */
export type DoctorGroup = (typeof DOCTOR_GROUPS)[number];

/** `prism test` options from the command line. Absent means "not given". */
export interface TestArgs {
  /** Positional file filters. */
  readonly filters: readonly string[];
  readonly config?: string;
  readonly workers?: number;
  readonly retries?: number;
  readonly timeoutMs?: number;
  readonly shard?: Shard;
  /** Reporter names, in order, split at commas. */
  readonly reporters?: readonly string[];
  readonly forbidOnly?: boolean;
  readonly grep?: string;
  /** `--project` names, in the order given (repeatable). */
  readonly projects?: readonly string[];
}

/** What the command line asks for. */
export type CliCommand =
  | { readonly command: 'help'; readonly topic?: 'test' | 'doctor'; readonly debug: boolean }
  | { readonly command: 'version'; readonly debug: boolean }
  | { readonly command: 'test'; readonly args: TestArgs; readonly debug: boolean }
  | {
      readonly command: 'doctor';
      readonly require: readonly DoctorGroup[];
      readonly debug: boolean;
    };

const COMMANDS = ['test', 'doctor', 'help'] as const;

const TEST_OPTIONS = {
  config: { type: 'string', short: 'c' },
  workers: { type: 'string', short: 'j' },
  retries: { type: 'string' },
  timeout: { type: 'string' },
  shard: { type: 'string' },
  reporter: { type: 'string', multiple: true },
  'forbid-only': { type: 'boolean' },
  grep: { type: 'string', short: 'g' },
  project: { type: 'string', short: 'p', multiple: true },
  help: { type: 'boolean', short: 'h' },
  debug: { type: 'boolean' },
} as const satisfies ParseArgsConfig['options'];

const DOCTOR_OPTIONS = {
  require: { type: 'string', multiple: true },
  help: { type: 'boolean', short: 'h' },
  debug: { type: 'boolean' },
} as const satisfies ParseArgsConfig['options'];

/**
 * Parses `prism` arguments (without `node` and the script path). Uses
 * `node:util` `parseArgs` in strict mode, so unknown options are errors.
 *
 * @param argv - For example `process.argv.slice(2)`.
 * @throws UsageError for unknown commands or options and invalid values, with the closest valid one.
 *
 * @example
 * ```ts
 * parseCli(['test', 'cart', '--workers', '2', '--reporter', 'list,junit']);
 * // { command: 'test', debug: false,
 * //   args: { filters: ['cart'], workers: 2, reporters: ['list', 'junit'] } }
 * ```
 */
export function parseCli(argv: readonly string[]): CliCommand {
  let rest = [...argv];
  let debug = false;
  while (rest[0] === '--debug') {
    debug = true;
    rest = rest.slice(1);
  }
  const first = rest[0];
  if (first === undefined || first === '--help' || first === '-h') {
    return { command: 'help', debug };
  }
  if (first === '--version' || first === '-v') return { command: 'version', debug };
  if (first.startsWith('-')) {
    throw new UsageError(
      `Unknown option "${first}". Put a command first, for example: prism test ${first}. Run prism --help for the commands.`,
    );
  }
  const args = rest.slice(1);
  switch (first) {
    case 'help': {
      const topic = args[0];
      if (topic === 'test' || topic === 'doctor') return { command: 'help', topic, debug };
      return { command: 'help', debug };
    }
    case 'test':
      return parseTest(args, debug);
    case 'doctor':
      return parseDoctor(args, debug);
    default:
      throw new UsageError(
        `Unknown command "${first}".${didYouMean(first, COMMANDS, 'prism ')} Commands: prism test, prism doctor. Run prism --help for details.`,
      );
  }
}

function parse<O extends NonNullable<ParseArgsConfig['options']>>(
  command: string,
  args: readonly string[],
  options: O,
) {
  try {
    return parseArgs({ args: [...args], options, strict: true, allowPositionals: true });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    const message = (error as Error).message;
    const flag = /'(-{1,2}[^' ,]+)/.exec(message)?.[1] ?? '';
    const names = Object.keys(options).map((name) => `--${name}`);
    if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      throw new UsageError(
        `Unknown option "${flag}" for prism ${command}.${didYouMean(flag, names)} Run prism ${command} --help for the options.`,
        { cause: error },
      );
    }
    if (code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      const long = /--[\w-]+/.exec(message)?.[0] ?? flag;
      throw new UsageError(
        options[long.slice(2)]?.type === 'boolean'
          ? `${long} takes no value. Write ${long} on its own.`
          : `${long} needs a value, for example: ${long} ${example(long)}.`,
        { cause: error },
      );
    }
    throw new UsageError(message, { cause: error });
  }
}

function example(flag: string): string {
  switch (flag) {
    case '--shard':
      return '1/4';
    case '--reporter':
      return 'junit';
    case '--grep':
      return '@smoke';
    case '--config':
      return 'prism.config.ts';
    case '--require':
      return 'android';
    case '--timeout':
      return '60000';
    case '--project':
      return 'chromium';
    default:
      return '2';
  }
}

function wholeNumber(flag: string, value: string, min: number): number {
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n < min) {
    throw new UsageError(
      `${flag} must be a whole number >= ${min}, but got "${value}". For example: ${flag} ${example(flag)}.`,
    );
  }
  return n;
}

/**
 * Parses `--shard i/n` (1-based).
 *
 * @example
 * ```ts
 * parseShard('2/4'); // { current: 2, total: 4 }
 * ```
 */
export function parseShard(value: string): Shard {
  const m = /^(\d+)\/(\d+)$/.exec(value.trim());
  const current = Number(m?.[1]);
  const total = Number(m?.[2]);
  if (m === null || current < 1 || total < 1 || current > total) {
    throw new UsageError(
      `--shard must be <current>/<total> with 1 <= current <= total, but got "${value}". For example, --shard 1/4 runs the first of four shards.`,
    );
  }
  return { current, total };
}

function splitList(values: readonly string[] | undefined, flag: string): string[] | undefined {
  if (values === undefined) return undefined;
  const items = values.flatMap((v) => v.split(',')).map((v) => v.trim());
  if (items.some((v) => v === '')) {
    throw new UsageError(`${flag} got an empty name. For example: ${flag} ${example(flag)}.`);
  }
  return items;
}

function parseTest(args: readonly string[], debug: boolean): CliCommand {
  const { values, positionals } = parse('test', args, TEST_OPTIONS);
  const isDebug = debug || values.debug === true;
  if (values.help === true) return { command: 'help', topic: 'test', debug: isDebug };
  const reporters = splitList(values.reporter, '--reporter');
  if (values.project?.some((p) => p.trim() === '') === true) {
    throw new UsageError('--project got an empty name. For example: --project chromium.');
  }
  if (values.grep === '')
    throw new UsageError('--grep needs a pattern, for example: --grep @smoke.');
  if (values.grep !== undefined) {
    try {
      new RegExp(values.grep);
    } catch (error) {
      throw new UsageError(
        `--grep "${values.grep}" is not a valid regular expression: ${(error as Error).message}. Escape special characters such as ( [ + ? with a backslash.`,
      );
    }
  }
  const testArgs: TestArgs = {
    filters: positionals,
    ...(values.config === undefined ? {} : { config: values.config }),
    ...(values.workers === undefined
      ? {}
      : { workers: wholeNumber('--workers', values.workers, 1) }),
    ...(values.retries === undefined
      ? {}
      : { retries: wholeNumber('--retries', values.retries, 0) }),
    ...(values.timeout === undefined
      ? {}
      : { timeoutMs: wholeNumber('--timeout', values.timeout, 0) }),
    ...(values.shard === undefined ? {} : { shard: parseShard(values.shard) }),
    ...(reporters === undefined ? {} : { reporters }),
    ...(values['forbid-only'] === true ? { forbidOnly: true } : {}),
    ...(values.grep === undefined ? {} : { grep: values.grep }),
    ...(values.project === undefined ? {} : { projects: values.project }),
  };
  return { command: 'test', args: testArgs, debug: isDebug };
}

function parseDoctor(args: readonly string[], debug: boolean): CliCommand {
  const { values, positionals } = parse('doctor', args, DOCTOR_OPTIONS);
  const isDebug = debug || values.debug === true;
  if (values.help === true) return { command: 'help', topic: 'doctor', debug: isDebug };
  if (positionals.length > 0) {
    throw new UsageError(
      `prism doctor takes no arguments, but got "${positionals.join(' ')}". To make a group of checks required, use --require ${positionals[0] ?? 'android'}.`,
    );
  }
  const groups = splitList(values.require, '--require') ?? [];
  const require: DoctorGroup[] = [];
  for (const group of groups) {
    if (!(DOCTOR_GROUPS as readonly string[]).includes(group)) {
      throw new UsageError(
        `--require got "${group}", which is not a group of checks.${didYouMean(group, DOCTOR_GROUPS)} Groups: ${DOCTOR_GROUPS.join(', ')}.`,
      );
    }
    if (!require.includes(group as DoctorGroup)) require.push(group as DoctorGroup);
  }
  return { command: 'doctor', require, debug: isDebug };
}

/** `prism --help`. */
export const MAIN_HELP = `Usage: prism <command> [options]

Commands:
  test [filters...]   Run tests (prism test --help for the options)
  doctor              Check this machine for web, Android and iOS testing

Options:
  -h, --help          Show help
  -v, --version       Show the prismtest version
  --debug             Show stack traces of errors

Exit codes: 0 passed, 1 tests failed or a required check failed, 2 usage or config error.
`;

/** `prism test --help`. */
export const TEST_HELP = `Usage: prism test [filters...] [options]

Runs the tests under testDir. Filters keep only test files whose path contains
one of them: prism test cart tests/login.test.ts

Options:
  -c, --config <file>    Config file (default: prism.config.{ts,mts,js,mjs} in this directory)
  -j, --workers <n>      Worker processes (default: half the CPUs)
  --retries <n>          Retries of a failed test (default: 0)
  --timeout <ms>         Time limit of each test phase, 0 for none (default: 30000)
  --shard <i>/<n>        Run shard i of n, for example --shard 1/4
  --reporter <name>      list, junit, html, a path (from this directory), a scoped
                         package or prism-reporter-*; repeatable or comma-separated
                         (default: list). Options come from the config.
  --forbid-only          Fail if test.only or describe.only is used (default: on when CI is set)
  -g, --grep <regex>     Run only tests whose describe and test titles match
  -p, --project <name>   Run only this project of the config's projects; repeatable
                         (default: every project)
  --debug                Show stack traces of errors
  -h, --help             Show this help

Command-line options override the config file.
`;

/** `prism doctor --help`. */
export const DOCTOR_HELP = `Usage: prism doctor [--require <group>]

Checks Node.js, a Chrome/Chromium browser, Java, the Android SDK, adb and
connected devices, and Xcode on macOS. Runs local commands only: no network
calls, no telemetry.

What it prints: versions, the paths of the browser it found by searching
standard locations, of adb, of the Android SDK (ANDROID_HOME or
ANDROID_SDK_ROOT), of JAVA_HOME and of the selected Xcode, and the serials and
models of connected devices. No other environment variable values; the value
of PRISM_CHROMIUM_PATH is never printed.

Options:
  --require <group>      Also fail (exit 1) when a check of this group fails:
                         web, android or ios; repeatable or comma-separated.
                         Node.js is always required.
  --debug                Show stack traces of errors
  -h, --help             Show this help
`;
