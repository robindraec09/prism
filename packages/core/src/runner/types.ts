/**
 * Public types of the Prism test runner (runner.md). Kept in one module so
 * reporters and plugins can import them without pulling in the runner.
 */
import type { LaunchConfig } from '../launch/options.js';

/**
 * Per-test or per-describe settings. A `describe`'s details apply to
 * everything inside it; a test's own details win.
 *
 * @example
 * ```ts
 * import { test, type TestDetails } from '@prismtest/core';
 *
 * const slow: TestDetails = { timeoutMs: 120_000, retries: 2, actionTimeoutMs: 20_000 };
 * test('imports a big file', slow, async () => {});
 * ```
 */
export interface TestDetails {
  /** Time limit for each phase of an attempt (runner.md §4). `0` means no limit. Default: the config's `timeoutMs`. */
  readonly timeoutMs?: number;
  /** How many times a failed test is run again. Default: the config's `retries`. */
  readonly retries?: number;
  /** Auto-wait timeout for actions (`act`) during this test. */
  readonly actionTimeoutMs?: number;
  /** Timeout for retrying assertions (`expect`) during this test. */
  readonly expectTimeoutMs?: number;
}

/**
 * Where a test was declared.
 *
 * @example
 * ```ts
 * import type { SourceLocation } from '@prismtest/core';
 *
 * const at: SourceLocation = { file: '/repo/tests/cart.test.ts', line: 12, column: 3 };
 * ```
 */
export interface SourceLocation {
  /** Absolute path of the file. */
  readonly file: string;
  /** 1-based line. */
  readonly line: number;
  /** 1-based column. */
  readonly column: number;
}

/**
 * The worker a fixture or hook runs in. Passed to worker fixtures and to
 * `beforeAll`/`afterAll` hooks.
 *
 * @example
 * ```ts
 * import { test } from '@prismtest/core';
 *
 * test.beforeAll(async (_, workerInfo) => {
 *   console.log(`worker ${workerInfo.workerIndex}`);
 * });
 * ```
 */
export interface WorkerInfo {
  /** 0-based index of the worker process, stable for its life. A replacement after a crash gets a new index. */
  readonly workerIndex: number;
  /**
   * The project this worker runs (`RunConfig.projects`); absent when the run
   * has no projects. A worker runs the files of one project only.
   */
  readonly project?: string;
}

/**
 * The running test attempt. The second argument of a test body, of
 * `beforeEach`/`afterEach` hooks, and the third of test fixtures.
 *
 * @example
 * ```ts
 * import { act, by, test } from '@prismtest/core';
 *
 * test('signs in', async ({ session }, testInfo) => {
 *   // Stop waiting as soon as the test times out.
 *   await act(session, by.text('Sign in'), { kind: 'tap' }, { signal: testInfo.signal });
 * });
 * ```
 */
export interface TestInfo extends WorkerInfo {
  /** The test's own title. */
  readonly title: string;
  /** Describe titles and the test title, outermost first (the file is not included). */
  readonly titlePath: readonly string[];
  /** Absolute path of the test file. */
  readonly file: string;
  /** 0 on the first attempt, 1 on the first retry, … */
  readonly retry: number;
  /** How many retries this test has. */
  readonly retries: number;
  /** The time limit of each phase of this attempt; 0 means none. */
  readonly timeoutMs: number;
  /** Aborted when the attempt times out. Pass it to `act` and `expect` so they stop waiting. */
  readonly signal: AbortSignal;
}

/**
 * An error as it crosses from a worker to the host and reporters. Secret text
 * is already masked.
 *
 * @example
 * ```ts
 * import { formatTestError, type SerializedError } from '@prismtest/core';
 *
 * const error: SerializedError = {
 *   name: 'PrismAssertionError',
 *   message: 'expect(testId="total").toHaveText("Paid") failed …',
 *   code: 'assertion-failed',
 *   expected: "'Paid'",
 *   actual: "'Pending'",
 * };
 * formatTestError(error); // includes "Expected: 'Paid'" and "Received: 'Pending'"
 * ```
 */
export interface SerializedError {
  /** Error class name, for example `PrismError`, `TypeError`, `AssertionError`. */
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  /** `PrismError` code, for example `assertion-failed` or `element-not-found`. */
  readonly code?: string;
  readonly retryable?: boolean;
  /** `PrismError.details`, JSON-safe. */
  readonly details?: Readonly<Record<string, unknown>>;
  /** For assertion errors: the matcher, for example `toHaveText`. */
  readonly matcher?: string;
  /** For assertion errors: `true` for `.not` matchers. */
  readonly negated?: boolean;
  /** For assertion errors: the expected value, rendered with `util.inspect`. */
  readonly expected?: string;
  /** For assertion errors: the value received, rendered with `util.inspect`. */
  readonly actual?: string;
  /** `true` when the error is an assertion failure (reported as a JUnit `<failure>`). */
  readonly isAssertion?: boolean;
}

/**
 * Status of one attempt of a test.
 *
 * @example
 * ```ts
 * import type { AttemptStatus } from '@prismtest/core';
 *
 * const status: AttemptStatus = 'timedOut';
 * ```
 */
export type AttemptStatus = 'passed' | 'failed' | 'timedOut' | 'skipped';

/**
 * Final outcome of a test across its attempts: `flaky` means an attempt
 * failed and a retry passed.
 *
 * @example
 * ```ts
 * import type { TestOutcome } from '@prismtest/core';
 *
 * const outcome: TestOutcome = 'flaky';
 * ```
 */
export type TestOutcome = 'passed' | 'failed' | 'flaky' | 'skipped';

/**
 * Output a test (or the worker between tests) wrote to stdout or stderr,
 * already masked.
 *
 * @example
 * ```ts
 * import type { TestOutput } from '@prismtest/core';
 *
 * const line: TestOutput = { stream: 'stdout', text: 'hello\n', testId: 'cart.test.ts#0', attempt: 0 };
 * ```
 */
export interface TestOutput {
  readonly stream: 'stdout' | 'stderr';
  readonly text: string;
  /** The test that was running, if any. */
  readonly testId?: string;
  /** Its attempt index. */
  readonly attempt?: number;
  /** The file the worker was running, if any. */
  readonly file?: string;
}

/**
 * One attempt of a test.
 *
 * @example
 * ```ts
 * import type { TestAttemptResult } from '@prismtest/core';
 *
 * const attempt: TestAttemptResult = {
 *   attempt: 0, status: 'passed', durationMs: 12, startTime: Date.now(), errors: [], workerIndex: 0,
 *   stdout: [], stderr: [],
 * };
 * ```
 */
export interface TestAttemptResult {
  /** 0 for the first run, 1 for the first retry, … */
  readonly attempt: number;
  readonly status: AttemptStatus;
  readonly durationMs: number;
  /** `Date.now()` when the attempt started. */
  readonly startTime: number;
  /** The first is the main error; teardown and hook errors follow. Empty when passed or skipped. */
  readonly errors: readonly SerializedError[];
  readonly workerIndex: number;
  /** Text written to stdout during the attempt, in order. */
  readonly stdout: readonly string[];
  /** Text written to stderr during the attempt, in order. */
  readonly stderr: readonly string[];
}

/**
 * What reporters know about a test before and while it runs.
 *
 * @example
 * ```ts
 * import type { TestCaseInfo } from '@prismtest/core';
 *
 * const info: TestCaseInfo = {
 *   id: 'tests/cart.test.ts#0', file: '/repo/tests/cart.test.ts', relativeFile: 'tests/cart.test.ts',
 *   title: 'adds an item', titlePath: ['cart', 'adds an item'], retries: 0, timeoutMs: 30_000,
 * };
 * ```
 */
export interface TestCaseInfo {
  /**
   * Unique in the run: the file relative to `testDir`, `#`, and the test's
   * index in that file; with projects, then `@` and the project name
   * (`tests/cart.test.ts#0@firefox`).
   */
  readonly id: string;
  /** The project the test ran in; absent when the run has no projects. */
  readonly project?: string;
  /** Absolute path of the test file. */
  readonly file: string;
  /** The file relative to `testDir`, with `/`. */
  readonly relativeFile: string;
  readonly title: string;
  /** Describe titles and the test title. */
  readonly titlePath: readonly string[];
  readonly location?: SourceLocation;
  readonly retries: number;
  readonly timeoutMs: number;
}

/**
 * A test with all its attempts and its outcome.
 *
 * @example
 * ```ts
 * import type { TestCaseResult } from '@prismtest/core';
 *
 * function isFlaky(test: TestCaseResult): boolean {
 *   return test.outcome === 'flaky';
 * }
 * ```
 */
export interface TestCaseResult extends TestCaseInfo {
  readonly outcome: TestOutcome;
  readonly attempts: readonly TestAttemptResult[];
  /** Sum of all attempts. */
  readonly durationMs: number;
}

/**
 * An error outside any test: a file that failed to import, a failing
 * `afterAll` hook or worker fixture teardown, a crashed worker, a reporter
 * that threw, `forbidOnly`.
 *
 * @example
 * ```ts
 * import type { RunError } from '@prismtest/core';
 *
 * const e: RunError = { file: '/repo/tests/a.test.ts', error: { name: 'SyntaxError', message: 'Unexpected token' } };
 * ```
 */
export interface RunError {
  readonly error: SerializedError;
  /** The project whose file or worker it came from, if any. */
  readonly project?: string;
  /** The file it belongs to, if any. */
  readonly file?: string;
  /** The file relative to `testDir`. */
  readonly relativeFile?: string;
}

/**
 * Counts of test outcomes.
 *
 * @example
 * ```ts
 * import type { RunStats } from '@prismtest/core';
 *
 * const stats: RunStats = { total: 3, passed: 1, failed: 1, flaky: 1, skipped: 0 };
 * ```
 */
export interface RunStats {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly flaky: number;
  readonly skipped: number;
}

/**
 * The result of {@link runTests}. `status` is `failed` when any test failed
 * or there was any run error; flaky tests do not fail the run.
 *
 * @example
 * ```ts
 * import { runTests } from '@prismtest/core';
 *
 * const result = await runTests({ testDir: 'tests' });
 * process.exitCode = result.status === 'passed' ? 0 : 1;
 * ```
 */
export interface RunResult {
  readonly status: 'passed' | 'failed';
  /** Tests in file order, then declaration order. */
  readonly tests: readonly TestCaseResult[];
  readonly errors: readonly RunError[];
  readonly stats: RunStats;
  /** `Date.now()` when the run started. */
  readonly startTime: number;
  readonly durationMs: number;
  /** Absolute test directory. */
  readonly testDir: string;
  /** Test files this run (and shard) covered, absolute, sorted; a file run by several projects is listed once. */
  readonly files: readonly string[];
  readonly workers: number;
  readonly shard?: Shard;
  /** Names of the projects that ran, in config order; absent when the run has no projects. */
  readonly projects?: readonly string[];
}

/**
 * What reporters get in `onBegin`.
 *
 * @example
 * ```ts
 * import type { Reporter } from '@prismtest/core';
 *
 * const reporter: Reporter = {
 *   onBegin: (info) => console.log(`${info.files.length} files on ${info.workers} workers`),
 * };
 * ```
 */
export interface RunBeginInfo {
  readonly testDir: string;
  readonly files: readonly string[];
  readonly workers: number;
  readonly shard?: Shard;
  readonly startTime: number;
  /** Names of the projects that run, in config order; absent when the run has no projects. */
  readonly projects?: readonly string[];
}

/**
 * One project of a run (`RunConfig.projects`): the same tests with other
 * launch settings, for example one project per browser or device. Every
 * project runs every test file its `testMatch` finds, in its own workers,
 * with its `use` laid over the run's `use`.
 *
 * @example
 * ```ts
 * import type { Project } from '@prismtest/core';
 *
 * const projects: Project[] = [
 *   { name: 'chromium', use: { platform: 'web', headless: true } },
 *   { name: 'pixel', use: { platform: 'android', device: 'emulator-5554' } },
 *   { name: 'api', testMatch: 'api/**\/*.test.ts' },
 * ];
 * ```
 */
export interface Project {
  /** Unique, non-empty. Shown in reports and selected with `projectFilter` (`prism test --project`). */
  readonly name: string;
  /**
   * Launch defaults of this project, laid over `RunConfig.use` key by key
   * (a shallow merge: a key given here replaces the run's value as a whole).
   * Checked like `RunConfig.use`, including the driver's option schema.
   */
  readonly use?: LaunchConfig;
  /** Globs relative to `testDir` for this project. Default: `RunConfig.testMatch`. */
  readonly testMatch?: string | readonly string[];
}

/**
 * Receives run events on the host. Every method is optional and may be
 * async; the runner awaits each call, calls reporters in order, and turns an
 * exception into a run error (the other reporters still run).
 *
 * @example
 * ```ts
 * import { runTests, type Reporter } from '@prismtest/core';
 *
 * const dots: Reporter = {
 *   onTestEnd: (_test, attempt) => process.stdout.write(attempt.status === 'passed' ? '.' : 'F'),
 *   onEnd: (result) => console.log(`\n${result.stats.passed}/${result.stats.total} passed`),
 * };
 * await runTests({ testDir: 'tests', reporters: [dots] });
 * ```
 */
export interface Reporter {
  /** Before any file runs. */
  onBegin?(info: RunBeginInfo): void | Promise<void>;
  /** An attempt starts. Not called for skipped tests, which only get `onTestEnd`. */
  onTestBegin?(test: TestCaseInfo, attempt: number): void | Promise<void>;
  /** An attempt ended; called once per attempt, so a retried test calls it several times. */
  onTestEnd?(test: TestCaseInfo, attempt: TestAttemptResult): void | Promise<void>;
  /** A worker wrote to stdout or stderr. */
  onOutput?(output: TestOutput): void | Promise<void>;
  /** An error outside any test. */
  onError?(error: RunError): void | Promise<void>;
  /** After every worker stopped. Write report files here. */
  onEnd?(result: RunResult): void | Promise<void>;
}

/**
 * A shard of the run: shard `current` of `total`, 1-based.
 *
 * @example
 * ```ts
 * import type { Shard } from '@prismtest/core';
 *
 * const second: Shard = { current: 2, total: 4 };
 * ```
 */
export interface Shard {
  readonly current: number;
  readonly total: number;
}

/**
 * Options of {@link runTests}.
 *
 * @example
 * ```ts
 * import type { RunConfig } from '@prismtest/core';
 *
 * const config: RunConfig = {
 *   testDir: 'tests',
 *   testMatch: '**\/*.test.ts',
 *   workers: 4,
 *   retries: process.env.CI ? 2 : 0,
 *   timeoutMs: 30_000,
 *   expectTimeoutMs: 10_000,
 *   shard: { current: 1, total: 2 },
 *   grep: /@smoke/,
 * };
 * ```
 */
export interface RunConfig {
  /** Where to look for test files. Default: `process.cwd()`. */
  readonly testDir?: string;
  /** Globs relative to `testDir`. Default: `**\/*.{test,spec}.{ts,mts,cts,js,mjs,cjs}`. */
  readonly testMatch?: string | readonly string[];
  /** Globs relative to `testDir` to leave out. Default: `**\/node_modules/**`. */
  readonly testIgnore?: string | readonly string[];
  /** Worker processes. Default: half the CPUs, at least 1; never more than the files. */
  readonly workers?: number;
  /** Retries of a failed test. Default: 0. */
  readonly retries?: number;
  /** Time limit of each phase of a test attempt, of each hook and worker fixture teardown. Default: 30 000 ms; 0 means none. */
  readonly timeoutMs?: number;
  /** Auto-wait timeout for actions in the workers (`setAutoWaitDefaults`). */
  readonly actionTimeoutMs?: number;
  /** Timeout of retrying assertions in the workers (`setAutoWaitDefaults`). */
  readonly expectTimeoutMs?: number;
  /**
   * Launch defaults in the workers (`setLaunchDefaults`): what the `app`
   * fixture launches, and the defaults of every `launch()` call, for example
   * `{ platform: 'web', headless: true }`. Plain data only (launch.md §5).
   */
  readonly use?: LaunchConfig;
  /**
   * Make any `test.only` or `describe.only` a run error, so a forgotten
   * `.only` cannot silently skip tests. Default: `true` when the `CI`
   * environment variable is set (and not `0` or `false`), else `false`.
   */
  readonly forbidOnly?: boolean;
  /**
   * Keep only test files whose path contains one of these strings (the
   * positional filters of `prism test cart login`). Matched against the
   * absolute path with `/` separators, so `cart`, `tests/cart.test.ts` and
   * `checkout/` all work; a backslash in a filter is read as `/`. Applied before
   * sharding. Default: every file `testMatch` finds.
   */
  readonly fileFilters?: readonly string[];
  /**
   * Run only tests whose describe titles and test title, joined with spaces,
   * match this regular expression (a string is compiled with `new RegExp`).
   * Other tests are left out of the run and the reports. Tags in titles work:
   * `grep: /@smoke/`. No matching test in the run is a run error (not checked
   * when `shard` is set: a shard may hold no match). `only` focuses among the
   * tests grep kept.
   */
  readonly grep?: RegExp | string;
  /**
   * Run only this shard. Without projects it splits the files; with projects
   * it splits the (project, file) pairs, so one shard can hold a file for one
   * project and not for another.
   */
  readonly shard?: Shard;
  /**
   * Run the test files once per project, each project with its own `use`
   * and optional `testMatch` (runner.md §5.3). Names must be unique. Without
   * projects the run is one implicit project with `use`.
   */
  readonly projects?: readonly Project[];
  /**
   * Run only the projects with these names (`prism test --project`). Each
   * name must be a project of `projects`; an unknown name is an
   * `invalid-request` error with the closest name. Projects run in config
   * order whatever the order here. Default: every project.
   */
  readonly projectFilter?: readonly string[];
  readonly reporters?: readonly Reporter[];
  /**
   * Text to mask in everything reported, for example tokens from the
   * environment. Scoped to this run; entries shorter than 4 characters are
   * ignored (`MIN_SECRET_LENGTH`).
   */
  readonly secrets?: readonly string[];
  /**
   * The most cookie `name=value` pairs each test worker keeps for masking;
   * the host, which masks raw output for all of them, keeps this many times
   * the number of workers. Every cookie value is masked in
   * reports; a cookie that is not a likely secret is masked where it follows
   * its name (`sid=***`), which needs its pair registered (runner.md §7).
   * Past the cap, new pairs are masked only where they are structured data
   * (cookie objects, `Cookie` and `Set-Cookie` headers), and the run emits
   * one Node.js warning with code `PRISM_COOKIE_PAIR_CAP`
   * (`COOKIE_PAIR_CAP_WARNING_CODE`). Raise it when tests register many
   * distinct cookies; memory grows with it. A whole number >= 1. Default:
   * 10,000.
   *
   * Load tests take their own `maxCookiePairs` (`loadTest()` or the
   * `runLoadTest` option of `@prismtest/perf`), applied in each of their
   * worker threads (runner.md §7).
   *
   * @example
   * ```ts
   * import { runTests } from '@prismtest/core';
   *
   * await runTests({ testDir: 'tests', maxCookiePairs: 50_000 });
   * ```
   */
  readonly maxCookiePairs?: number;
  /**
   * Extra Node.js flags for the worker processes, after the host's own flags
   * (inspector flags excepted).
   */
  readonly execArgv?: readonly string[];
  /**
   * How long a worker may go without answering (its event loop blocked, for
   * example by a synchronous endless loop) before the host kills it and
   * fails what it was running. Default: twice `timeoutMs` plus 5 s; `0`
   * turns the watchdog off (also the default when `timeoutMs` is 0).
   */
  readonly workerWatchdogMs?: number;
  /**
   * Cancels the run when aborted: nothing new starts, workers tear down their
   * fixtures and kill what they started, and the promise resolves with a
   * `cancelled` run error. SIGINT and SIGTERM do the same while a run is in
   * progress (a second signal kills the workers at once).
   */
  readonly signal?: AbortSignal;
}
