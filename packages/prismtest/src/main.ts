import { readFileSync } from 'node:fs';

import { isPrismError, runTests, type RunResult } from '@prismtest/core';

import {
  DOCTOR_USAGE,
  MAIN_USAGE,
  TEST_USAGE,
  parseDoctorArgs,
  parseTestArgs,
  type TestArgs,
} from './args.js';
import { loadConfig, mergeRunConfig, type LoadedConfig } from './config.js';
import { isCliError } from './errors.js';
import type { TextSink } from './list-reporter.js';
import { createReporters } from './reporters.js';

/**
 * Exit codes of `prism` (cli.md §2).
 *
 * @example
 * ```ts
 * import { EXIT_CODES, runCli } from 'prismtest';
 *
 * const code = await runCli(['test']);
 * if (code === EXIT_CODES.usage) console.error('check the command line or prism.config.ts');
 * ```
 */
export const EXIT_CODES = {
  /** Every test passed (flaky tests included), or the doctor found no failure. */
  ok: 0,
  /** A test or the run failed, or a doctor check failed. */
  failed: 1,
  /** Bad flags, a bad or missing config, a missing reporter, or no test files found. */
  usage: 2,
} as const;

/**
 * Where `runCli` reads and writes. Defaults to the real process.
 *
 * @example
 * ```ts
 * import type { CliIO } from 'prismtest';
 *
 * const out: string[] = [];
 * const io: CliIO = { stdout: { write: (t) => out.push(t) }, cwd: '/repo' };
 * ```
 */
export interface CliIO {
  readonly stdout?: TextSink;
  readonly stderr?: TextSink;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Runs the `prism` command line and resolves with its exit code; the `prism`
 * bin is `process.exitCode = await runCli(process.argv.slice(2))`.
 *
 * @param argv - Arguments after `prism`, for example `['test', '--workers', '2']`.
 * @param io - Streams, current directory and environment.
 * @returns 0, 1 or 2; see {@link EXIT_CODES}.
 *
 * @example
 * ```ts
 * import { runCli } from 'prismtest';
 *
 * process.exitCode = await runCli(['test', '--reporter', 'list,junit', 'cart']);
 * ```
 */
export async function runCli(argv: readonly string[], io: CliIO = {}): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case undefined:
        stderr.write(`${MAIN_USAGE}\n`);
        return EXIT_CODES.usage;
      case '-h':
      case '--help':
      case 'help':
        stdout.write(`${MAIN_USAGE}\n`);
        return EXIT_CODES.ok;
      case '-v':
      case '--version':
        stdout.write(`${version()}\n`);
        return EXIT_CODES.ok;
      case 'test':
        return await testCommand(parseTestArgs(rest), { stdout, stderr, cwd, env });
      case 'doctor':
        return await doctorCommand(rest, stdout);
      default:
        stderr.write(
          `Unknown command "${command}". Prism has: test, doctor.\nRun "prism --help" for usage.\n`,
        );
        return EXIT_CODES.usage;
    }
  } catch (error) {
    if (isCliError(error)) {
      stderr.write(`Error: ${error.message}\n`);
      return EXIT_CODES.usage;
    }
    // runTests rejects invalid options (workers: 0, a bad glob) with invalid-request.
    if (isPrismError(error) && error.code === 'invalid-request') {
      stderr.write(`Error: ${error.message}\n`);
      return EXIT_CODES.usage;
    }
    stderr.write(
      `Error: prism ${command ?? ''} stopped on an unexpected error. Please report it with the output below.\n${
        error instanceof Error ? (error.stack ?? error.message) : String(error)
      }\n`,
    );
    return EXIT_CODES.failed;
  }
}

async function testCommand(
  args: TestArgs,
  io: { stdout: TextSink; stderr: TextSink; cwd: string; env: Readonly<Record<string, string | undefined>> },
): Promise<number> {
  if (args.help) {
    io.stdout.write(`${TEST_USAGE}\n`);
    return EXIT_CODES.ok;
  }
  const loaded: LoadedConfig = await loadConfig({
    cwd: io.cwd,
    ...(args.config === undefined ? {} : { configPath: args.config }),
  });
  const specs = args.reporters ?? loaded.config.reporters ?? ['list'];
  const reporters = await createReporters(specs, {
    rootDir: loaded.rootDir,
    stdout: io.stdout,
    stderr: io.stderr,
    env: io.env,
  });
  const result = await runTests({ ...mergeRunConfig(loaded, args), reporters });
  const code = exitCodeFor(result);
  const hasList = specs.some((s) => s === 'list' || (Array.isArray(s) && s[0] === 'list'));
  if (!hasList && result.status === 'failed') {
    // Without the list reporter nothing has told the user why.
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const parts = [
      ...(result.stats.failed > 0 ? [`${plural(result.stats.failed, 'test')} failed`] : []),
      ...(result.errors.length > 0 ? [plural(result.errors.length, 'run error')] : []),
    ];
    const first = result.errors[0]?.error.message;
    io.stderr.write(
      `prism test: ${parts.join(', ')}.${first === undefined ? '' : ` First error: ${first}`}\n`,
    );
  }
  return code;
}

/**
 * Maps a run result to the exit code of `prism test`: 0 when it passed
 * (flaky tests pass), 2 when nothing ran because of a setup problem (no test
 * files, an empty shard), else 1.
 *
 * @param result - From `runTests`.
 * @returns 0, 1 or 2.
 *
 * @example
 * ```ts
 * import { exitCodeFor, runTests } from 'prismtest';
 *
 * process.exitCode = exitCodeFor(await runTests({ testDir: 'tests' }));
 * ```
 */
export function exitCodeFor(result: RunResult): number {
  if (result.status === 'passed') return EXIT_CODES.ok;
  const setupOnly =
    result.tests.length === 0 &&
    result.errors.length > 0 &&
    result.errors.every((e) => e.error.code === 'invalid-request');
  return setupOnly ? EXIT_CODES.usage : EXIT_CODES.failed;
}

async function doctorCommand(argv: readonly string[], stdout: TextSink): Promise<number> {
  const args = parseDoctorArgs(argv);
  if (args.help) {
    stdout.write(`${DOCTOR_USAGE}\n`);
    return EXIT_CODES.ok;
  }
  const { formatDoctorReport, runDoctor } = await import('./doctor.js');
  const report = await runDoctor({ require: args.require });
  stdout.write(args.json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctorReport(report));
  return report.ok ? EXIT_CODES.ok : EXIT_CODES.failed;
}

function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}
