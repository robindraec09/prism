import { existsSync, statSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';

import { isPrismError, runTests, type RunConfig, type RunResult } from '@prismtest/core';

import {
  DOCTOR_HELP,
  MAIN_HELP,
  TEST_HELP,
  parseCli,
  type DoctorGroup,
  type TestArgs,
} from './args.js';
import { loadConfig, toRunConfig } from './config.js';
import { formatDoctorReport, runChecks, systemDoctorEnv, type DoctorEnv } from './doctor.js';
import { registerBundledDrivers } from './drivers.js';
import { UsageError, didYouMean } from './errors.js';
import { packageInfo } from './package-info.js';
import { chooseReporters, loadReporters } from './reporters.js';

/**
 * What the CLI reads and writes, so tests can run it in-process.
 *
 * @example
 * ```ts
 * const out: string[] = [];
 * const io: CliIO = { cwd: '/repo', env: {}, stdout: (t) => out.push(t), stderr: (t) => out.push(t) };
 * ```
 */
export interface CliIO {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Replaces `runTests` (tests). */
  readonly runTests?: (config: RunConfig) => Promise<RunResult>;
  /** Replaces the real machine for `prism doctor` (tests). */
  readonly doctorEnv?: () => Promise<DoctorEnv>;
}

/** Exit code of a usage or configuration error. */
export const EXIT_USAGE = 2;

function processIO(): CliIO {
  return {
    cwd: process.cwd(),
    env: process.env,
    stdout: (text) => void process.stdout.write(text),
    stderr: (text) => void process.stderr.write(text),
  };
}

/**
 * Runs the `prism` command line and resolves with the exit code: 0 passed,
 * 1 tests failed (or a required doctor check failed), 2 usage or config
 * error. Errors print as one message, with stack traces only under `--debug`
 * or `PRISM_DEBUG=1`.
 *
 * @param argv - Arguments after the script, for example `process.argv.slice(2)`.
 * @param io - Working directory, environment and output; the real process by default.
 * @returns The exit code.
 *
 * @example
 * ```ts
 * import { main } from './cli.js'; // what bin.ts does
 *
 * process.exitCode = await main(['test', '--workers', '2']);
 * ```
 */
export async function main(argv: readonly string[], io: CliIO = processIO()): Promise<number> {
  let debug = io.env['PRISM_DEBUG'] === '1' || argv.includes('--debug');
  try {
    const parsed = parseCli(argv);
    debug ||= parsed.debug;
    switch (parsed.command) {
      case 'help':
        io.stdout(
          parsed.topic === 'test' ? TEST_HELP : parsed.topic === 'doctor' ? DOCTOR_HELP : MAIN_HELP,
        );
        return 0;
      case 'version':
        io.stdout(`${packageInfo().version}\n`);
        return 0;
      case 'test':
        return await test(parsed.args, io);
      case 'doctor':
        return await doctor(parsed.require, io);
    }
  } catch (error) {
    const usage =
      error instanceof UsageError || (isPrismError(error) && error.code === 'invalid-request');
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(usage ? `prism: ${message}\n` : `prism: unexpected error: ${message}\n`);
    if (debug) {
      io.stderr(`${stackOf(error)}\n`);
    } else if (!usage) {
      io.stderr(
        'Run again with --debug to see the stack trace, and report it if it looks like a bug in Prism.\n',
      );
    }
    return usage ? EXIT_USAGE : 1;
  }
}

function stackOf(error: unknown): string {
  const parts: string[] = [];
  for (let e: unknown = error, depth = 0; e !== undefined && depth < 5; depth++) {
    parts.push(e instanceof Error ? (e.stack ?? e.message) : String(e));
    e = e instanceof Error ? e.cause : undefined;
    if (e !== undefined) parts.push('Caused by:');
  }
  return parts.join('\n');
}

/**
 * Turns positional filters into `fileFilters`: a filter that names an
 * existing file or directory (from `cwd`) becomes its absolute path, so
 * `tests/unit` does not also match `tests/unit2`; anything else is kept as a
 * substring.
 *
 * @example
 * ```ts
 * toFileFilters(['tests/unit', 'cart'], '/repo'); // ['/repo/tests/unit/', 'cart'] when tests/unit exists
 * ```
 */
export function toFileFilters(filters: readonly string[], cwd: string): string[] {
  return filters.map((filter) => {
    const abs = resolve(cwd, filter);
    if (!existsSync(abs)) return filter;
    return statSync(abs).isDirectory() ? `${abs}${abs.endsWith(sep) ? '' : sep}` : abs;
  });
}

async function test(args: TestArgs, io: CliIO): Promise<number> {
  // runTests checks use against its driver's options schema in this process (launch.md §9.4),
  // so the bundled drivers must resolve here too, also for a config that does not import prismtest.
  registerBundledDrivers();
  const { config, rootDir, file } = await loadConfig({
    cwd: io.cwd,
    ...(args.config === undefined ? {} : { explicit: args.config }),
  });
  checkProjectArgs(
    args.projects,
    config.projects?.map((p) => p.name),
    file,
  );
  const reporters = await loadReporters(chooseReporters(args.reporters, config.reporters, io.cwd), {
    rootDir,
    list: { write: io.stdout, writeError: io.stderr },
  });
  const runConfig: RunConfig = {
    ...toRunConfig(config, rootDir),
    ...(args.workers === undefined ? {} : { workers: args.workers }),
    ...(args.retries === undefined ? {} : { retries: args.retries }),
    ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
    ...(args.shard === undefined ? {} : { shard: args.shard }),
    ...(args.forbidOnly === true ? { forbidOnly: true } : {}),
    ...(args.grep === undefined ? {} : { grep: args.grep }),
    ...(args.projects === undefined ? {} : { projectFilter: args.projects }),
    ...(args.filters.length === 0 ? {} : { fileFilters: toFileFilters(args.filters, io.cwd) }),
    reporters,
  };
  const result = await (io.runTests ?? runTests)(runConfig);
  return result.status === 'passed' ? 0 : 1;
}

/**
 * Checks `--project` names against the config's projects before anything
 * runs, so a typo is a usage error (exit code 2) with the closest name.
 */
function checkProjectArgs(
  wanted: readonly string[] | undefined,
  names: readonly string[] | undefined,
  file: string | undefined,
): void {
  if (wanted === undefined) return;
  const where = file === undefined ? 'no config file was found' : basename(file);
  if (names === undefined) {
    throw new UsageError(
      `--project ${wanted[0] ?? ''} needs projects in the config, but ${file === undefined ? where : `${where} defines none`}. ` +
        "Add for example projects: [{ name: 'chromium', use: { platform: 'web' } }].",
    );
  }
  for (const name of wanted) {
    if (!names.includes(name)) {
      throw new UsageError(
        `--project "${name}" is not a project in ${where}.${didYouMean(name, names)} Projects: ${names.join(', ')}.`,
      );
    }
  }
}

async function doctor(require: readonly DoctorGroup[], io: CliIO): Promise<number> {
  const env = await (io.doctorEnv ?? systemDoctorEnv)();
  const info = packageInfo();
  io.stdout(
    `prism doctor: ${info.name} ${info.version}, Node.js ${env.nodeVersion} on ${env.platform}\n\n`,
  );
  const results = await runChecks(env, { require });
  const { text, exitCode } = formatDoctorReport(results, { require, platform: env.platform });
  io.stdout(text);
  return exitCode;
}
