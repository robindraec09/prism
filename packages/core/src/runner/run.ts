import { fork, spawn, type ChildProcess } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PrismError } from '../driver/errors.js';
import { formatDuration } from '../format-duration.js';
import { checkLaunchConfig } from '../launch/launch.js';
import { checkLaunchOptions, launchSecrets } from '../launch/options.js';
import {
  COOKIE_PAIR_CAP_WARNING_CODE,
  cookiePairCapWarning,
  DEFAULT_MAX_COOKIE_PAIRS,
  SecretRegistry,
} from '../secrets.js';
import { checkTimeout } from '../wait/config.js';
import {
  DEFAULT_TEST_IGNORE,
  DEFAULT_TEST_MATCH,
  findTestFiles,
  relativeTo,
  toPosix,
} from './glob.js';
import type {
  CollectedTest,
  HostMessage,
  JobEntry,
  WorkerConfig,
  WorkerMessage,
} from './messages.js';
import { MaskingBuffer, appendTail } from './output.js';
import { planProjects, type ProjectPlan } from './projects.js';
import { maskSerializedError, serializeError } from './serialize.js';
import type {
  Reporter,
  RunConfig,
  RunError,
  RunResult,
  SerializedError,
  Shard,
  TestAttemptResult,
  TestCaseInfo,
  TestCaseResult,
  TestOutcome,
  TestOutput,
} from './types.js';

/**
 * Default time limit of each test phase, hook, worker fixture setup step and
 * worker teardown: 30 s. `RunConfig.timeoutMs` and per-test `timeoutMs`
 * override it; `0` means no limit.
 *
 * @example
 * ```ts
 * import { DEFAULT_TEST_TIMEOUT_MS, runTests } from '@prismtest/core';
 *
 * // Twice the default for a slow device farm.
 * await runTests({ testDir: 'tests', timeoutMs: 2 * DEFAULT_TEST_TIMEOUT_MS });
 * ```
 */
export const DEFAULT_TEST_TIMEOUT_MS = 30_000;

/** How long the host waits for a stopped worker to exit before killing it. */
const EXIT_GRACE_MS = 5_000;
/** Added to twice the test timeout for the default `workerWatchdogMs`. */
const WATCHDOG_GRACE_MS = 5_000;
/** How much of a worker's raw stderr is kept for crash reports. */
const STDERR_TAIL = 4_000;
/** After a worker exited, how long its stdio may stay open (held by a grandchild). */
const CLOSE_GRACE_MS = 2_000;
/** After a cancellation, how long workers get to tear down before they are killed. */
const CANCEL_GRACE_MS = 3_000;
/** Watchdog bound for a worker that has not sent `ready` yet (slow start-up). */
const STARTUP_LIMIT_MS = 60_000;

function invalid(message: string, param: string): PrismError {
  return new PrismError({ code: 'invalid-request', message, details: { param } });
}

function checkWhole(value: unknown, name: string, min: number, hint: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
    throw invalid(
      `runTests() option "${name}" must be a whole number >= ${min}, but got ${String(value)}. ${hint}`,
      name,
    );
  }
  return value;
}

function checkShard(shard: Shard): Shard {
  const total = checkWhole(
    shard.total,
    'shard.total',
    1,
    'Pass for example { current: 1, total: 4 }.',
  );
  const current = checkWhole(shard.current, 'shard.current', 1, 'Shards count from 1.');
  if (current > total) {
    throw invalid(
      `runTests() option "shard" is ${current}/${total}, but shard.current cannot be more than shard.total. Shards count from 1, so use 1 to ${total}.`,
      'shard.current',
    );
  }
  return { current, total };
}

/**
 * Compiles `RunConfig.grep`. The `g` and `y` flags are dropped: they make
 * `RegExp.test` stateful, so every other test would be left out.
 */
function compileGrep(grep: RegExp | string): RegExp {
  if (grep instanceof RegExp) return new RegExp(grep.source, grep.flags.replace(/[gy]/g, ''));
  if (typeof grep !== 'string' || grep === '') {
    throw invalid(
      `runTests() option "grep" must be a RegExp or a non-empty string, but got ${grep === '' ? 'an empty string' : typeof grep}. Pass for example grep: /@smoke/.`,
      'grep',
    );
  }
  try {
    return new RegExp(grep);
  } catch (error) {
    throw invalid(
      `runTests() option "grep" is not a valid regular expression: ${(error as Error).message}. Escape special characters such as ( [ + ? with a backslash.`,
      'grep',
    );
  }
}

function checkFileFilters(filters: unknown): string[] {
  if (!Array.isArray(filters) || filters.some((f) => typeof f !== 'string' || f === '')) {
    throw invalid(
      'runTests() option "fileFilters" must be an array of non-empty strings, for example ["cart", "tests/login.test.ts"].',
      'fileFilters',
    );
  }
  return filters.map((f: string) => f.replaceAll('\\', '/'));
}

/** `true` when the CI environment variable is set to something other than "", "0" or "false". */
function isCI(): boolean {
  const value = process.env['CI'];
  return value !== undefined && value !== '' && value !== '0' && value.toLowerCase() !== 'false';
}

/** Node strips TypeScript types by default from 22.18 (22.x) and 23.6 on. */
function stripsTypesByDefault(version = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  if (major === 22) return minor >= 18;
  if (major === 23) return minor >= 6;
  return major > 23;
}

const INSPECTOR_FLAG =
  /^--(inspect|inspect-brk|inspect-wait|inspect-port|debug-port|debug|debug-brk|inspect-publish-uid)(=|$)/;

/**
 * Flags that describe how the host itself was started, not how code should
 * load: with them a worker would run the host's `-e` script, a REPL, the
 * test runner or a file watcher instead of its entry point.
 */
const HOST_ONLY_FLAGS = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-i',
  '--interactive',
  '-c',
  '--check',
  '--input-type',
  '--test',
  '--watch',
  '--watch-path',
  '--watch-preserve-output',
  '--run',
]);

/** Host-only and inspector flags whose value may be the next argument. */
const FLAGS_WITH_VALUE = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '--input-type',
  '--watch-path',
  '--run',
  '--inspect-port',
  '--debug-port',
]);

/**
 * Node flags for the workers (runner.md §5.1): the host's own flags (so
 * `--import`, `--conditions`, `--require`, loaders and memory limits carry
 * over) without inspector flags (each worker would fight for the debugger
 * port), plus `--experimental-strip-types` on Node versions that need it for
 * TypeScript files, unless the host already decided about type stripping.
 * `process.features.typescript` alone cannot tell: it is `'strip'` both by
 * default and when the host passed the flag itself.
 */
export function workerExecArgv(
  hostArgv: readonly string[],
  extra: readonly string[],
  nodeVersion = process.versions.node,
): string[] {
  const out: string[] = [];
  for (let i = 0; i < hostArgv.length; i++) {
    const arg = hostArgv[i] ?? '';
    const name = arg.split('=')[0] ?? arg;
    if (INSPECTOR_FLAG.test(arg) || HOST_ONLY_FLAGS.has(name) || name.startsWith('--test-')) {
      // `--inspect-port 9230`, `-e "code"`: the value is a separate argument.
      if (!arg.includes('=') && FLAGS_WITH_VALUE.has(name)) i++;
      continue;
    }
    out.push(arg);
  }
  out.push(...extra);
  const decided = out.some((a) =>
    /^--(no-)?experimental-(strip|transform)-types$/.test(a.split('=')[0] ?? ''),
  );
  if (!decided && !stripsTypesByDefault(nodeVersion)) out.unshift('--experimental-strip-types');
  return out;
}

/** Kills a worker and, where the OS allows, everything it started (browsers, adb, …). */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    killer.on('error', () => child.kill('SIGKILL'));
    return;
  }
  try {
    // Workers are started detached, so each leads its own process group.
    process.kill(-pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/** After a worker exited: kill what it left behind in its process group (POSIX). */
function reapGroup(child: ChildProcess): void {
  if (process.platform === 'win32' || child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // Nothing left.
  }
}

interface FileState {
  readonly file: string;
  readonly relativeFile: string;
  /** The project that runs this file (the implicit one without projects). */
  readonly plan: ProjectPlan;
  /** Tests by index, once a worker collected the file. */
  tests?: Map<number, TestEntry>;
}

interface TestEntry {
  readonly index: number;
  readonly info: TestCaseInfo;
  readonly attempts: TestAttemptResult[];
  /** Output of the running attempt. */
  stdout: string[];
  stderr: string[];
  running?: { attempt: number; startTime: number; workerIndex: number };
}

/** A file to run: all of it, or the tests a previous worker did not finish (with their attempt). */
interface Job {
  readonly state: FileState;
  readonly run: 'all' | readonly JobEntry[];
}

/** Where output goes: a test attempt and/or a file, or nowhere in particular. */
interface Sink {
  readonly entry?: TestEntry;
  readonly attempt?: number;
  readonly file?: string;
}

interface WorkerHandle {
  readonly index: number;
  /** The project whose files this worker runs (runner.md §5.3). */
  readonly plan: ProjectPlan;
  readonly child: ChildProcess;
  ready: boolean;
  stopping: boolean;
  stopped: boolean;
  /** `finalize` ran: the worker is gone and accounted for. */
  finalized: boolean;
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  closeTimer?: NodeJS.Timeout;
  stopTimer?: NodeJS.Timeout;
  /** Raw stdout/stderr of the process, masked across chunk boundaries. */
  readonly raw: Record<'stdout' | 'stderr', MaskingBuffer>;
  /** Captured test output (over IPC), masked across chunks, with where it goes. */
  readonly ipc: Record<'stdout' | 'stderr', { buffer: MaskingBuffer; sink: Sink }>;
  job?: Job;
  /** Attempts recorded during the current job: a job that records none must not be resumed again. */
  jobAttempts: number;
  stderrTail: string;
  /** `Date.now()` of the last message: the watchdog's measure of life. */
  lastSeen: number;
  /** Set when the watchdog killed it: how long it had been silent. */
  hungMs?: number;
}

/** A test is final when it passed, was skipped, or used all its attempts. */
function isFinal(entry: TestEntry): boolean {
  const last = entry.attempts[entry.attempts.length - 1];
  if (last === undefined) return false;
  if (last.status === 'passed' || last.status === 'skipped') return true;
  return entry.attempts.length > entry.info.retries;
}

/**
 * Runs test files in worker processes and reports the results (RUN-1,
 * runner.md). Collects files under `testDir` by glob, keeps this shard,
 * hands files to `workers` child processes as they become idle, retries
 * failed tests in fresh workers, and calls `reporters`. Resolves when every
 * worker has stopped and every reporter's `onEnd` has finished; it rejects
 * only for invalid options. Test failures are in the result, not thrown.
 *
 * @param config - Where the tests are and how to run them; see {@link RunConfig}.
 * @returns The results of every test, run errors and counts.
 * @throws PrismError `invalid-request` for invalid options or an unreadable `testDir`.
 *
 * @example
 * ```ts
 * import { runTests } from '@prismtest/core';
 * import { junitReporter } from '@prismtest/reporter-junit';
 *
 * const result = await runTests({
 *   testDir: 'tests',
 *   workers: 4,
 *   retries: 1,
 *   reporters: [junitReporter({ outputFile: 'test-results/junit.xml' })],
 * });
 * console.log(`${result.stats.passed} passed, ${result.stats.flaky} flaky, ${result.stats.failed} failed`);
 * process.exitCode = result.status === 'passed' ? 0 : 1;
 * ```
 */
export async function runTests(config: RunConfig = {}): Promise<RunResult> {
  const startTime = Date.now();
  const started = performance.now();
  const timeoutMs = checkTimeout(config.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS, 'timeoutMs');
  const retries = checkWhole(config.retries ?? 0, 'retries', 0, 'Use retries: 0 for no retries.');
  if (config.actionTimeoutMs !== undefined) checkTimeout(config.actionTimeoutMs, 'actionTimeoutMs');
  if (config.expectTimeoutMs !== undefined) checkTimeout(config.expectTimeoutMs, 'expectTimeoutMs');
  if (config.use !== undefined) checkLaunchOptions(config.use, 'use', true);
  const watchdogMs = checkTimeout(
    config.workerWatchdogMs ?? (timeoutMs === 0 ? 0 : 2 * timeoutMs + WATCHDOG_GRACE_MS),
    'workerWatchdogMs',
  );
  const heartbeatMs =
    watchdogMs === 0 ? 0 : Math.max(20, Math.min(1_000, Math.floor(watchdogMs / 4)));
  const maxWorkers = checkWhole(
    config.workers ?? Math.max(1, Math.floor(availableParallelism() / 2)),
    'workers',
    1,
    'Use workers: 1 to run files one after another.',
  );
  const shard = config.shard === undefined ? undefined : checkShard(config.shard);
  const grep = config.grep === undefined ? undefined : compileGrep(config.grep);
  const fileFilters = config.fileFilters === undefined ? [] : checkFileFilters(config.fileFilters);
  const forbidOnly = config.forbidOnly ?? isCI();
  // Driver option schemas, when use names a platform this process can resolve (launch.md §9.4).
  if (config.use !== undefined) await checkLaunchConfig(config.use);
  // Projects (runner.md §5.3): each with its use merged over config.use and checked the same way.
  const plans = await planProjects(config);
  const usesProjects = config.projects !== undefined;
  const projectNames = usesProjects
    ? plans.flatMap((p) => (p.name === undefined ? [] : [p.name]))
    : undefined;
  // Secrets of this run only: config.secrets plus what workers register while running.
  const secrets = new SecretRegistry();
  for (const secret of config.secrets ?? []) secrets.add(secret);
  const maxCookiePairs = checkWhole(
    config.maxCookiePairs ?? DEFAULT_MAX_COOKIE_PAIRS,
    'maxCookiePairs',
    1,
    'For example maxCookiePairs: 50_000 when tests register more cookies.',
  );
  // The host holds the pairs of every worker, so it keeps the cap of each of them.
  secrets.setMaxCookiePairs(maxCookiePairs * maxWorkers);
  // Once per run, whether the host's registry (all workers' pairs) or a worker's reaches the cap.
  let cookieCapWarned = false;
  const warnCookieCap = (): void => {
    if (cookieCapWarned) return;
    cookieCapWarned = true;
    process.emitWarning(cookiePairCapWarning(maxCookiePairs, maxWorkers), {
      code: COOKIE_PAIR_CAP_WARNING_CODE,
    });
  };
  secrets.onCookieCapReached(warnCookieCap);
  // Credentials in use.baseUrl and secret-named use.app.env values (launch.md §5).
  for (const use of [config.use, ...plans.map((p) => p.use)]) {
    for (const secret of use === undefined ? [] : launchSecrets(use)) secrets.add(secret);
  }
  const reporters = [...(config.reporters ?? [])];
  const testDir = resolve(config.testDir ?? process.cwd());

  // One (project, file) pair per file each project runs, project by project in config order.
  const found = new Map<ProjectPlan, number>();
  let pairs: { plan: ProjectPlan; file: string }[] = [];
  const listed = new Map<string, Promise<string[]>>();
  for (const plan of plans) {
    // Projects that share testMatch share one walk of testDir.
    const key = JSON.stringify(plan.testMatch ?? null);
    let walk = listed.get(key);
    if (walk === undefined) {
      walk = findTestFiles({
        testDir,
        ...(plan.testMatch === undefined ? {} : { testMatch: plan.testMatch }),
        ...(config.testIgnore === undefined ? {} : { testIgnore: config.testIgnore }),
      });
      listed.set(key, walk);
    }
    const planFiles = await walk;
    found.set(plan, planFiles.length);
    for (const file of planFiles) {
      const path = toPosix(file);
      if (fileFilters.length === 0 || fileFilters.some((filter) => path.includes(filter))) {
        pairs.push({ plan, file });
      }
    }
  }
  const foundTotal = [...found.values()].reduce((a, b) => a + b, 0);
  const filtered = pairs.length;
  // findTestFiles sorts by the `/` relative path, so shards are the same on every OS.
  if (shard !== undefined) pairs = pairs.filter((_, i) => i % shard.total === shard.current - 1);
  const files = [...new Set(pairs.map((p) => p.file))].sort((a, b) =>
    relativeTo(testDir, a) < relativeTo(testDir, b) ? -1 : 1,
  );

  const errors: RunError[] = [];
  let pendingSignal: NodeJS.Signals | undefined;
  const stateKey = (plan: ProjectPlan, file: string): string => `${plan.index}\n${file}`;
  const fileStates = new Map<string, FileState>(
    pairs.map(({ plan, file }) => [
      stateKey(plan, file),
      { file, relativeFile: relativeTo(testDir, file), plan },
    ]),
  );
  const workerCount = Math.min(maxWorkers, pairs.length);
  // Set by runPool; the signal handlers and config.signal call them.
  let cancelRun: ((why: string) => void) | undefined;
  let killAll: (() => void) | undefined;

  // Reporter calls run one after another, in event order.
  let reporting = Promise.resolve();
  const report = (call: (r: Reporter) => unknown): void => {
    reporting = reporting.then(async () => {
      for (const reporter of reporters) {
        try {
          await call(reporter);
        } catch (error) {
          const s = serializeError(error, secrets);
          errors.push({ error: { ...s, message: `A reporter failed: ${s.message}` } });
        }
      }
    });
  };
  const addError = (error: SerializedError, file?: string, plan?: ProjectPlan): void => {
    const runError: RunError = {
      error: maskSerializedError(error, secrets),
      ...(plan?.name === undefined ? {} : { project: plan.name }),
      ...(file === undefined ? {} : { file, relativeFile: relativeTo(testDir, file) }),
    };
    errors.push(runError);
    report((r) => r.onError?.(runError));
  };

  report((r) =>
    r.onBegin?.({
      testDir,
      files,
      workers: workerCount,
      ...(shard === undefined ? {} : { shard }),
      startTime,
      ...(projectNames === undefined ? {} : { projects: projectNames }),
    }),
  );

  const patternsOf = (plan: ProjectPlan): string =>
    [plan.testMatch ?? DEFAULT_TEST_MATCH].flat().join(', ');
  const ignored = [config.testIgnore ?? DEFAULT_TEST_IGNORE].flat().join(', ');
  if (pairs.length === 0) {
    const unit = usesProjects ? 'file(s) for the selected projects' : 'file(s)';
    addError({
      name: 'PrismError',
      code: 'invalid-request',
      message:
        foundTotal > 0 && filtered === 0
          ? `No test files match the filter${fileFilters.length === 1 ? '' : 's'} ${fileFilters.map((f) => `"${f}"`).join(', ')}: ${foundTotal} test ${unit} were found in ${testDir}, but none has a path that contains a filter. Check the spelling, or run without filters to see every file.`
          : filtered > 0 && shard !== undefined
            ? `Shard ${shard.current}/${shard.total} has no test files: only ${filtered} ${usesProjects ? '(project, file) pair(s)' : 'file(s)'} were found for ${shard.total} shards. Use fewer shards.`
            : usesProjects
              ? `No test files found in ${testDir} for the selected projects: ${plans.map((p) => `"${p.name ?? ''}" matching ${patternsOf(p)}`).join('; ')} (ignoring ${ignored}). Check testDir and each project's testMatch.`
              : `No test files found in ${testDir} matching ${patternsOf(plans[0] ?? { index: 0 })} (ignoring ${ignored}). Check testDir and testMatch.`,
    });
  } else {
    // A project whose testMatch finds nothing is almost always a typo: say so, but run the others.
    for (const plan of usesProjects ? plans : []) {
      if (found.get(plan) !== 0) continue;
      addError(
        {
          name: 'PrismError',
          code: 'invalid-request',
          message: `Project "${plan.name ?? ''}" has no test files: nothing in ${testDir} matches ${patternsOf(plan)} (ignoring ${ignored}). Check the project's testMatch, or select the other projects with --project.`,
        },
        undefined,
        plan,
      );
    }
    // SIGINT/SIGTERM: the first one cancels the run (workers tear down, reports are
    // written), a second one kills the workers at once; the signal is then raised
    // again so the process ends as it would have without us (runner.md §5).
    let signalled: NodeJS.Signals | undefined;
    const reraise = (signal: NodeJS.Signals) => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      process.kill(process.pid, signal);
    };
    const onSignal = (signal: NodeJS.Signals) => {
      if (signalled !== undefined) {
        killAll?.();
        reraise(signal);
        return;
      }
      signalled = signal;
      cancelRun?.(`The run was interrupted by ${signal}.`);
    };
    const onSigint = () => onSignal('SIGINT');
    const onSigterm = () => onSignal('SIGTERM');
    const onAbort = () => {
      if (config.signal !== undefined) cancelRun?.(abortMessage(config.signal));
    };
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    config.signal?.addEventListener('abort', onAbort);
    try {
      await runPool();
      await reporting;
    } finally {
      config.signal?.removeEventListener('abort', onAbort);
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    }
    if (signalled !== undefined) {
      // Let reporters write their files first; then end as the signal would have.
      pendingSignal = signalled;
    }
  }

  await reporting;
  // Not per shard: one shard of a filtered run may hold no match while others do, so with
  // shard set an empty result is fine (runner.md §5.2).
  if (
    grep !== undefined &&
    shard === undefined &&
    pendingSignal === undefined &&
    errors.length === 0
  ) {
    const collected = [...fileStates.values()].reduce((n, s) => n + (s.tests?.size ?? 0), 0);
    if (collected === 0) {
      addError({
        name: 'PrismError',
        code: 'invalid-request',
        message: `No tests match grep ${String(grep)} in ${files.length} file(s). grep is matched against the describe titles and the test title, joined with spaces (not the file name; pass file filters for that). Check the pattern.`,
      });
      await reporting;
    }
  }
  const tests = collectResults();
  const count = (outcome: TestOutcome) => tests.filter((t) => t.outcome === outcome).length;
  const stats = {
    total: tests.length,
    passed: count('passed'),
    failed: count('failed'),
    flaky: count('flaky'),
    skipped: count('skipped'),
  };
  const final: RunResult = {
    status: stats.failed > 0 || errors.length > 0 ? 'failed' : 'passed',
    tests,
    errors: [...errors],
    stats,
    startTime,
    durationMs: Math.round(performance.now() - started),
    testDir,
    files,
    workers: workerCount,
    ...(shard === undefined ? {} : { shard }),
    ...(projectNames === undefined ? {} : { projects: projectNames }),
  };
  report((r) => r.onEnd?.(final));
  await reporting;
  if (pendingSignal !== undefined) process.kill(process.pid, pendingSignal);
  // A reporter that failed in onEnd still fails the run.
  return errors.length > final.errors.length
    ? { ...final, errors: [...errors], status: 'failed' }
    : final;

  function collectResults(): TestCaseResult[] {
    const out: TestCaseResult[] = [];
    for (const state of fileStates.values()) {
      for (const entry of [...(state.tests?.values() ?? [])]) {
        const attempts = entry.attempts;
        out.push({
          ...entry.info,
          outcome: outcomeOf(attempts),
          attempts,
          durationMs: attempts.reduce((sum, a) => sum + a.durationMs, 0),
        });
      }
    }
    return out;
  }

  async function runPool(): Promise<void> {
    const queue: Job[] = pairs.flatMap(({ plan, file }) => {
      const state = fileStates.get(stateKey(plan, file));
      return state === undefined ? [] : [{ state, run: 'all' as const }];
    });
    const here = import.meta.url;
    const entry = fileURLToPath(
      new URL(here.endsWith('.ts') ? './worker-entry.ts' : './worker-entry.js', here),
    );
    const execArgv = workerExecArgv(process.execArgv, config.execArgv ?? []);
    let nextIndex = 0;
    let startupFailed = false;
    /** Set once the run is cancelled (signal, AbortSignal): why. */
    let cancelled: string | undefined;
    let cancelTimer: NodeJS.Timeout | undefined;
    const live = new Set<WorkerHandle>();
    let finish!: () => void;
    const finished = new Promise<void>((r) => (finish = r));

    const watchdog =
      watchdogMs === 0
        ? undefined
        : setInterval(() => {
            const now = Date.now();
            for (const w of live) {
              if (w.stopped || w.finalized || w.hungMs !== undefined) continue;
              // Loading core and the hook takes a while on a slow machine before the first
              // heartbeat: a start-up gets its own, larger bound (runner.md §5).
              const limit = w.ready ? watchdogMs : Math.max(watchdogMs, STARTUP_LIMIT_MS);
              if (now - w.lastSeen > limit) {
                w.hungMs = now - w.lastSeen;
                killTree(w.child);
              }
            }
          }, heartbeatMs);

    const sendTo = (w: WorkerHandle, message: HostMessage) => {
      try {
        w.child.send(message);
      } catch {
        // The close handler reports a worker that is gone.
      }
    };

    const stopWorker = (w: WorkerHandle) => {
      if (w.stopping) return;
      w.stopping = true;
      sendTo(w, { type: 'stop' });
    };

    /** Gives an idle worker the next job of its project, or stops it (runner.md §5.3). */
    const dispatch = (w: WorkerHandle) => {
      const at = cancelled === undefined ? queue.findIndex((j) => j.state.plan === w.plan) : -1;
      const job = at < 0 ? undefined : queue.splice(at, 1)[0];
      if (job === undefined) {
        stopWorker(w);
        return;
      }
      w.job = job;
      w.jobAttempts = 0;
      sendTo(w, { type: 'runFile', file: job.state.file, run: job.run });
    };

    /**
     * Starts workers while there is room: each for the project of the first queued job
     * that the project's starting workers will not pick up anyway.
     */
    const maybeSpawn = () => {
      const active = () => [...live].filter((w) => !w.stopping).length;
      while (cancelled === undefined && !startupFailed && active() < workerCount) {
        const starting = new Map<ProjectPlan, number>();
        for (const w of live) {
          if (!w.ready && !w.stopping) starting.set(w.plan, (starting.get(w.plan) ?? 0) + 1);
        }
        const waiting = new Map<ProjectPlan, number>();
        let next: ProjectPlan | undefined;
        for (const job of queue) {
          const plan = job.state.plan;
          const n = (waiting.get(plan) ?? 0) + 1;
          waiting.set(plan, n);
          if (n > (starting.get(plan) ?? 0)) {
            next = plan;
            break;
          }
        }
        if (next === undefined) return;
        spawnWorker(next);
      }
    };

    /** Ends the pool once no worker is left. */
    const doneIfIdle = (lastWorkerIndex: number) => {
      if (live.size > 0) return;
      for (const job of queue.splice(0)) {
        failJob(
          job,
          lastWorkerIndex,
          'no worker process could be started (see the run errors), so this did not run.',
        );
      }
      if (watchdog !== undefined) clearInterval(watchdog);
      clearTimeout(cancelTimer);
      finish();
    };

    const failJob = (job: Job, workerIndex: number, why: string) => {
      if (job.state.tests === undefined) {
        addError(
          { name: 'PrismError', code: 'agent-crashed', message: `This file ${why}` },
          job.state.file,
          job.state.plan,
        );
        return;
      }
      for (const e of job.state.tests.values()) {
        if (!isFinal(e)) notRun(e, workerIndex, `Not run: ${why}`);
      }
    };

    /**
     * Cancels the run (SIGINT/SIGTERM, `config.signal`): nothing new starts, every
     * worker is disconnected so it tears down its fixtures and kills what it
     * started, and after CANCEL_GRACE_MS the host kills what is left (runner.md §5).
     */
    cancelRun = (why: string) => {
      if (cancelled !== undefined) return;
      cancelled = why;
      const notStarted = queue.splice(0);
      addError({
        name: 'PrismError',
        code: 'cancelled',
        message: `${why} Running tests were stopped${notStarted.length === 0 ? '' : ` and ${notStarted.length} queued file(s) did not run`}.`,
      });
      for (const job of notStarted) failJob(job, -1, 'the run was cancelled.');
      for (const w of live) {
        w.stopping = true;
        try {
          w.child.disconnect();
        } catch {
          // Already gone.
        }
      }
      cancelTimer = setTimeout(() => killAll?.(), CANCEL_GRACE_MS);
      doneIfIdle(-1);
    };
    killAll = () => {
      for (const w of live) killTree(w.child);
    };

    const spawnWorker = (plan: ProjectPlan) => {
      const index = nextIndex++;
      const child = fork(entry, [], {
        execArgv,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        serialization: 'advanced',
        // POSIX: its own process group, so killTree reaches what tests started.
        // Windows: not detached, so libuv keeps it in a kill-on-close job object and the OS
        // kills it (and what it started) if the host dies; detached Windows children would
        // also open a console window for every console program a test starts.
        detached: process.platform !== 'win32',
      });
      const w: WorkerHandle = {
        index,
        plan,
        child,
        ready: false,
        stopping: false,
        stopped: false,
        finalized: false,
        jobAttempts: 0,
        stderrTail: '',
        lastSeen: Date.now(),
        raw: { stdout: new MaskingBuffer(secrets), stderr: new MaskingBuffer(secrets) },
        ipc: {
          stdout: { buffer: new MaskingBuffer(secrets), sink: {} },
          stderr: { buffer: new MaskingBuffer(secrets), sink: {} },
        },
      };
      live.add(w);
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (text: string) => rawOutput(w, 'stdout', text));
      child.stderr?.on('data', (text: string) => {
        w.stderrTail = appendTail(w.stderrTail, text, STDERR_TAIL, secrets);
        rawOutput(w, 'stderr', text);
      });
      child.on('message', (message: WorkerMessage) => {
        w.lastSeen = Date.now();
        onMessage(w, message);
      });
      child.on('error', (error) => addError(serializeError(error, secrets), undefined, plan));
      // Reap the worker's process group as soon as it exits, then give stdio a bounded
      // time to close: a grandchild that inherited the worker's stdout would otherwise
      // keep 'close' from ever firing (runner.md §5).
      child.on('exit', (code, signal) => {
        w.exit = { code, signal };
        reapGroup(child);
        w.closeTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finalize(w);
        }, CLOSE_GRACE_MS);
      });
      child.on('close', (code, signal) => {
        w.exit ??= { code, signal };
        finalize(w);
      });
      const workerConfig: WorkerConfig = {
        workerIndex: index,
        timeoutMs,
        retries,
        secrets: config.secrets ?? [],
        maxCookiePairs,
        heartbeatMs,
        ...(grep === undefined ? {} : { grep: { source: grep.source, flags: grep.flags } }),
        ...(config.actionTimeoutMs === undefined
          ? {}
          : { actionTimeoutMs: config.actionTimeoutMs }),
        ...(config.expectTimeoutMs === undefined
          ? {}
          : { expectTimeoutMs: config.expectTimeoutMs }),
        ...(plan.use === undefined ? {} : { use: plan.use }),
        ...(plan.name === undefined ? {} : { project: plan.name }),
      };
      sendTo(w, { type: 'init', config: workerConfig });
    };

    const deliver = (stream: 'stdout' | 'stderr', sink: Sink, text: string) => {
      if (text === '') return;
      const { entry: target } = sink;
      if (target !== undefined) target[stream].push(text);
      const output: TestOutput = {
        stream,
        text,
        ...(target === undefined ? {} : { testId: target.info.id, attempt: sink.attempt ?? 0 }),
        ...(sink.file === undefined ? {} : { file: sink.file }),
      };
      report((r) => r.onOutput?.(output));
    };

    const rawOutput = (w: WorkerHandle, stream: 'stdout' | 'stderr', text: string) => {
      const file = w.job?.state.file;
      deliver(stream, file === undefined ? {} : { file }, w.raw[stream].push(text));
    };

    /** Emits what a stream held back (end of a test, end of a worker). */
    const flushIpc = (w: WorkerHandle) => {
      for (const stream of ['stdout', 'stderr'] as const) {
        const s = w.ipc[stream];
        deliver(stream, s.sink, s.buffer.flush());
      }
    };

    const recordAttempt = (entry: TestEntry, attempt: TestAttemptResult) => {
      entry.attempts.push(attempt);
      entry.stdout = [];
      entry.stderr = [];
      entry.running = undefined;
      const info = entry.info;
      report((r) => r.onTestEnd?.(info, attempt));
    };

    const notRun = (entry: TestEntry, workerIndex: number, message: string) => {
      recordAttempt(entry, {
        attempt: entry.attempts.length,
        status: 'failed',
        durationMs: 0,
        startTime: Date.now(),
        errors: [{ name: 'PrismError', code: 'agent-crashed', message }],
        workerIndex,
        stdout: [],
        stderr: [],
      });
    };

    /**
     * Queues the tests of `state` that are not final, as their next attempt, ahead of
     * other files (runner.md §4). Without progress in the last job they are failed
     * instead, so a file that kills every worker cannot loop forever.
     */
    const resume = (state: FileState, w: WorkerHandle, why: string) => {
      const remaining = [...(state.tests?.values() ?? [])].filter((e) => !isFinal(e));
      if (remaining.length === 0) return;
      if (w.jobAttempts === 0 || cancelled !== undefined) {
        for (const e of remaining) notRun(e, w.index, `Not run: ${why}`);
        return;
      }
      queue.unshift({
        state,
        run: remaining.map((e) => ({ index: e.index, attempt: e.attempts.length })),
      });
    };

    const onMessage = (w: WorkerHandle, message: WorkerMessage) => {
      // A worker runs one project, so its messages name a file of that project.
      const state =
        'file' in message && message.file !== undefined
          ? fileStates.get(stateKey(w.plan, message.file))
          : undefined;
      switch (message.type) {
        case 'ready':
          w.ready = true;
          dispatch(w);
          return;
        case 'alive':
          return;
        case 'secret':
          secrets.add(message.text);
          return;
        case 'cookie':
          secrets.addCookie(message.name, message.value);
          return;
        case 'cookieCap':
          warnCookieCap();
          return;
        case 'fileCollected': {
          if (state === undefined || state.tests !== undefined) return;
          state.tests = new Map(message.tests.map((t) => [t.index, newEntry(state, t)] as const));
          if (message.hasOnly && forbidOnly) {
            const at = message.onlyAt.map((l) => `line ${l.line}`).join(', ');
            addError(
              {
                name: 'PrismError',
                code: 'invalid-request',
                message: `${state.relativeFile} uses test.only or test.describe.only${at === '' ? '' : ` (${at})`}, but forbidOnly is set${config.forbidOnly === undefined ? ' (it defaults to true when the CI environment variable is set)' : ''}. Remove the .only before committing; it would silently skip the other tests.`,
              },
              state.file,
              state.plan,
            );
          }
          return;
        }
        case 'testBegin': {
          const entry = state?.tests?.get(message.index);
          if (entry === undefined) return;
          flushIpc(w);
          entry.stdout = [];
          entry.stderr = [];
          entry.running = { attempt: message.attempt, startTime: Date.now(), workerIndex: w.index };
          const attempt = message.attempt;
          report((r) => r.onTestBegin?.(entry.info, attempt));
          return;
        }
        case 'testEnd': {
          const entry = state?.tests?.get(message.index);
          if (entry === undefined) return;
          // Output held back for split secrets belongs to this attempt.
          flushIpc(w);
          w.jobAttempts++;
          recordAttempt(entry, {
            ...message.result,
            errors: message.result.errors.map((e) => maskSerializedError(e, secrets)),
            workerIndex: w.index,
            stdout: entry.stdout,
            stderr: entry.stderr,
          });
          return;
        }
        case 'output': {
          const entry = message.index === undefined ? undefined : state?.tests?.get(message.index);
          const sink: Sink = {
            ...(entry === undefined ? {} : { entry, attempt: message.attempt ?? 0 }),
            ...(state === undefined ? {} : { file: state.file }),
          };
          const s = w.ipc[message.stream];
          if (
            s.sink.entry !== sink.entry ||
            s.sink.attempt !== sink.attempt ||
            s.sink.file !== sink.file
          ) {
            deliver(message.stream, s.sink, s.buffer.flush());
            s.sink = sink;
          }
          deliver(message.stream, sink, s.buffer.push(message.text));
          return;
        }
        case 'error':
          addError(message.error, message.file, w.plan);
          return;
        case 'fileDone':
          flushIpc(w);
          if (state !== undefined) {
            resume(
              state,
              w,
              'the previous worker stopped without running this test. See the run errors.',
            );
          }
          w.job = undefined;
          if (message.retire) stopWorker(w);
          else dispatch(w);
          maybeSpawn();
          return;
        case 'stopped':
          w.stopped = true;
          w.stopTimer = setTimeout(() => killTree(w.child), EXIT_GRACE_MS);
          return;
      }
    };

    /** Runs once per worker, on 'close' or when the bounded wait for it ran out. */
    const finalize = (w: WorkerHandle) => {
      if (w.finalized) return;
      w.finalized = true;
      clearTimeout(w.closeTimer);
      clearTimeout(w.stopTimer);
      const file = w.job?.state.file;
      for (const stream of ['stdout', 'stderr'] as const) {
        deliver(stream, file === undefined ? {} : { file }, w.raw[stream].flush());
      }
      flushIpc(w);
      onClose(w, w.exit?.code ?? null, w.exit?.signal ?? null);
    };

    const onClose = (w: WorkerHandle, code: number | null, signal: NodeJS.Signals | null) => {
      live.delete(w);
      if (!w.stopped && !(w.stopping && code === 0)) {
        const how =
          w.hungMs !== undefined
            ? `killed after ${formatDuration(w.hungMs)} without an answer: its event loop was blocked, for example by a synchronous endless loop`
            : signal === null
              ? `exit code ${String(code)}`
              : `signal ${signal}`;
        const tail = appendTail(w.stderrTail, '', STDERR_TAIL, secrets).trim();
        const stderr = tail === '' ? '' : ` Its last stderr output:\n${tail}`;
        if (cancelled !== undefined) {
          if (w.job !== undefined) interrupted(w, w.job.state, cancelled);
        } else if (!w.ready) {
          startupFailed = true;
          addError(
            {
              name: 'PrismError',
              code: 'agent-crashed',
              message: `Worker ${w.index} exited (${how}) before it was ready. Check the Node.js flags (execArgv) and that @prismtest/core is installed correctly.${stderr}`,
            },
            undefined,
            w.plan,
          );
        } else if (w.job === undefined) {
          addError(
            {
              name: 'PrismError',
              code: 'agent-crashed',
              message: `Worker ${w.index} exited unexpectedly (${how}) between files or while tearing down worker fixtures.${stderr}`,
            },
            undefined,
            w.plan,
          );
        } else {
          crashed(w, w.job.state, how, stderr);
        }
      }
      maybeSpawn();
      doneIfIdle(w.index);
    };

    /** A worker stopped by cancellation: its running test failed, the rest did not run. */
    const interrupted = (w: WorkerHandle, state: FileState, why: string) => {
      const running = [...(state.tests?.values() ?? [])].find(
        (e) => e.running?.workerIndex === w.index,
      );
      if (running?.running !== undefined) {
        recordAttempt(running, {
          attempt: running.running.attempt,
          status: 'failed',
          durationMs: Date.now() - running.running.startTime,
          startTime: running.running.startTime,
          errors: [
            {
              name: 'PrismError',
              code: 'cancelled',
              message: `${why} This test was still running.`,
            },
          ],
          workerIndex: w.index,
          stdout: running.stdout,
          stderr: running.stderr,
        });
      }
      failJob({ state, run: 'all' }, w.index, 'the run was cancelled.');
    };

    const crashed = (w: WorkerHandle, state: FileState, how: string, stderr: string) => {
      const hung = w.hungMs !== undefined;
      if (state.tests === undefined) {
        addError(
          {
            name: 'PrismError',
            code: 'agent-crashed',
            message: hung
              ? `The worker process was ${how} while loading this file. Look for a loop at the top level of the file or a module it imports.${stderr}`
              : `The worker process exited unexpectedly (${how}) while loading this file. A top-level call to process.exit() or a crash in Node.js can cause this.${stderr}`,
          },
          state.file,
          state.plan,
        );
        return;
      }
      const running = [...state.tests.values()].find((e) => e.running?.workerIndex === w.index);
      if (running?.running !== undefined) {
        w.jobAttempts++;
        recordAttempt(running, {
          attempt: running.running.attempt,
          status: hung ? 'timedOut' : 'failed',
          durationMs: Date.now() - running.running.startTime,
          startTime: running.running.startTime,
          errors: [
            {
              name: 'PrismError',
              code: 'agent-crashed',
              message: hung
                ? `The worker process was ${how}. Look for a loop that never awaits in this test, its hooks or fixtures.${stderr}`
                : `The worker process exited unexpectedly (${how}) while this test was running. The test (or code it called) may have called process.exit(), run out of memory or crashed Node.js.${stderr}`,
            },
          ],
          workerIndex: w.index,
          stdout: running.stdout,
          stderr: running.stderr,
        });
      }
      resume(
        state,
        w,
        hung
          ? `the worker running this file was ${how} before this test started (in a beforeAll/afterAll hook or a worker fixture).${stderr}`
          : `the worker running this file exited unexpectedly (${how}) before this test started.${stderr}`,
      );
    };

    const newEntry = (state: FileState, t: CollectedTest): TestEntry => ({
      index: t.index,
      info: {
        id:
          state.plan.name === undefined
            ? `${state.relativeFile}#${t.index}`
            : `${state.relativeFile}#${t.index}@${state.plan.name}`,
        ...(state.plan.name === undefined ? {} : { project: state.plan.name }),
        file: state.file,
        relativeFile: state.relativeFile,
        title: t.title,
        titlePath: t.titlePath,
        ...(t.location === undefined ? {} : { location: t.location }),
        retries: t.retries,
        timeoutMs: t.timeoutMs,
      },
      attempts: [],
      stdout: [],
      stderr: [],
    });

    if (config.signal?.aborted === true) cancelRun(abortMessage(config.signal));
    maybeSpawn();
    doneIfIdle(-1);
    await finished;
  }
}

function abortMessage(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  const text =
    reason instanceof Error ? reason.message : reason === undefined ? '' : String(reason);
  return `The run was cancelled through its AbortSignal${text === '' ? '' : ` (${text})`}.`;
}

function outcomeOf(attempts: readonly TestAttemptResult[]): TestOutcome {
  const last = attempts[attempts.length - 1];
  // No attempt at all should not happen; never hide it as a pass.
  if (last === undefined) return 'failed';
  if (last.status === 'skipped') return 'skipped';
  if (last.status === 'passed') return attempts.length > 1 ? 'flaky' : 'passed';
  return 'failed';
}
