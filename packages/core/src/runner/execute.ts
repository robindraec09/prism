import { PrismError } from '../driver/errors.js';
import { formatDuration } from '../format-duration.js';
import { setAutoWaitDefaults, type AutoWaitDefaults } from '../wait/config.js';
import {
  whileRunning,
  type HookKind,
  type HookNode,
  type SuiteNode,
  type TestNode,
} from './collect.js';
import {
  FixturePool,
  workerFixturesFor,
  type FixtureRegistry,
  type Requested,
} from './fixtures.js';
import type { AttemptReport, CollectedTest, JobEntry, WorkerMessage } from './messages.js';
import { serializeError } from './serialize.js';
import type { AttemptStatus, SourceLocation, TestDetails, TestInfo, WorkerInfo } from './types.js';

/** What running one file needs from its worker. */
export interface ExecContext {
  readonly workerInfo: WorkerInfo;
  /** Worker-scope fixtures, shared by every file this worker runs. */
  readonly workerPool: FixturePool;
  /** Config defaults. */
  readonly timeoutMs: number;
  readonly retries: number;
  /**
   * Only tests whose describe and test titles, joined with spaces, match it
   * run and are reported; the others are left out as if they were not in the
   * file (runner.md §5.2).
   */
  readonly grep?: RegExp;
  readonly emit: (message: WorkerMessage) => void;
}

/** What is running right now, for output attribution and unhandled errors. */
export interface Current {
  file?: string;
  index?: number;
  attempt?: number;
  /** Errors of the running attempt; an unhandled error is added here. */
  errors?: unknown[];
  /** Title of the last test that ran, to explain an error that arrives after it ended. */
  lastTitle?: string;
  /** Test fixtures of the running attempt, so a worker whose host died can tear them down. */
  pool?: FixturePool;
}

/** Resolved settings of a test: config, then describes outer to inner, then the test. */
interface Effective {
  readonly timeoutMs: number;
  readonly retries: number;
  readonly actionTimeoutMs?: number;
  readonly expectTimeoutMs?: number;
}

function chainOf(suite: SuiteNode): SuiteNode[] {
  const chain: SuiteNode[] = [];
  for (let s: SuiteNode | undefined = suite; s !== undefined; s = s.parent) chain.unshift(s);
  return chain;
}

function effective(ctx: ExecContext, details: readonly TestDetails[]): Effective {
  let out: Effective = { timeoutMs: ctx.timeoutMs, retries: ctx.retries };
  for (const d of details) {
    out = {
      ...out,
      ...(d.timeoutMs === undefined ? {} : { timeoutMs: d.timeoutMs }),
      ...(d.retries === undefined ? {} : { retries: d.retries }),
      ...(d.actionTimeoutMs === undefined ? {} : { actionTimeoutMs: d.actionTimeoutMs }),
      ...(d.expectTimeoutMs === undefined ? {} : { expectTimeoutMs: d.expectTimeoutMs }),
    };
  }
  checkDetails(out);
  return out;
}

function checkDetails(e: Effective): void {
  for (const key of ['timeoutMs', 'actionTimeoutMs', 'expectTimeoutMs'] as const) {
    const v = e[key];
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
      throw new PrismError({
        code: 'invalid-request',
        message: `${key} must be a finite number of milliseconds >= 0, but got ${String(v)}. Pass for example { ${key}: 60_000 }.`,
        details: { param: key },
      });
    }
  }
  if (!Number.isInteger(e.retries) || e.retries < 0) {
    throw new PrismError({
      code: 'invalid-request',
      message: `retries must be a whole number >= 0, but got ${String(e.retries)}. Pass for example { retries: 2 }.`,
      details: { param: 'retries' },
    });
  }
}

function titlePath(test: TestNode): string[] {
  return [
    ...chainOf(test.parent)
      .map((s) => s.title)
      .filter((t) => t !== ''),
    test.title,
  ];
}

type Outcome = { kind: 'ok' } | { kind: 'error'; error: unknown } | { kind: 'timeout' };

/** Runs `run` with a time limit; `0` means none. Never rejects. */
export async function withTimeout(
  run: () => Promise<unknown>,
  timeoutMs: number,
): Promise<Outcome> {
  const work = run().then(
    () => ({ kind: 'ok' as const }),
    (error: unknown) => ({ kind: 'error' as const, error }),
  );
  if (timeoutMs === 0) return work;
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<{ kind: 'timeout' }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function where(location: SourceLocation | undefined): string {
  return location === undefined ? '' : ` (line ${location.line})`;
}

/** Applies a test's auto-wait timeouts; returns how to restore the previous ones. */
function applyAutoWait(e: Effective): () => void {
  const changes: { -readonly [K in keyof AutoWaitDefaults]?: number } = {};
  if (e.actionTimeoutMs !== undefined) changes.actionTimeoutMs = e.actionTimeoutMs;
  if (e.expectTimeoutMs !== undefined) changes.expectTimeoutMs = e.expectTimeoutMs;
  if (Object.keys(changes).length === 0) return () => undefined;
  const previous = setAutoWaitDefaults(changes);
  return () => setAutoWaitDefaults(previous);
}

/** A failed or timed-out step, ready to be reported. */
interface StepFailure {
  readonly error: unknown;
  readonly timedOut: boolean;
}

/**
 * Sets up the worker fixtures `users` need, each in its own time-limited
 * step (the fixture's `timeoutMs`, else `defaultTimeoutMs`), so a slow
 * worker fixture does not eat the first test's or hook's time (runner.md §4).
 */
async function setUpWorkerFixtures(
  pool: FixturePool,
  pairs: readonly { registry: FixtureRegistry; requested: Requested }[],
  withAutoTestFixtures: boolean,
  defaultTimeoutMs: number,
  user: string,
): Promise<StepFailure | undefined> {
  for (const { registry, requested } of pairs) {
    for (const def of workerFixturesFor(registry, [requested], withAutoTestFixtures)) {
      const limit = def.timeoutMs ?? defaultTimeoutMs;
      const outcome = await withTimeout(() => pool.setUpWorkerFixture(def, registry, user), limit);
      if (outcome.kind === 'error') return { error: outcome.error, timedOut: false };
      if (outcome.kind === 'timeout') {
        return {
          timedOut: true,
          error: new PrismError({
            code: 'timeout',
            retryable: false,
            message: `Worker fixture "${def.name}" did not finish setting up within ${formatDuration(limit)}. Make its setup faster, or give it more time with [fn, { scope: 'worker', timeoutMs: ${Math.max(limit * 2, 1_000)} }].`,
            details: { fixture: def.name, timeoutMs: limit },
          }),
        };
      }
    }
  }
  return undefined;
}

/**
 * Runs the selected tests of one collected file (runner.md §4) and reports
 * through `ctx.emit`. Each selected test runs once, as the attempt the host
 * asked for. Stops early, and asks for the worker to be replaced, after an
 * attempt timed out or failed with retries left: the host then resumes the
 * file in a fresh worker. Never rejects.
 *
 * @returns `retire: true` when the worker must not run more tests.
 */
export async function runFile(
  file: string,
  root: SuiteNode,
  allTests: readonly TestNode[],
  ctx: ExecContext,
  current: Current,
  run: 'all' | readonly JobEntry[] = 'all',
): Promise<{ retire: boolean }> {
  const grep = ctx.grep;
  // Tests that grep leaves out are neither run nor reported. A describe whose tests are
  // all left out runs no hooks, because runSuite only sees selected tests.
  const tests =
    grep === undefined ? allTests : allTests.filter((t) => grep.test(titlePath(t).join(' ')));
  const fileHasOnly = hasFocus(root);
  // With grep, `only` focuses among the tests grep kept: a focused test that grep left out
  // must not skip the kept ones (the run would pass having run nothing).
  const focused =
    grep === undefined
      ? fileHasOnly
      : tests.some((t) => [t.mode, ...chainOf(t.parent).map((s) => s.mode)].includes('only'));
  const runnable = new Set(tests.filter((t) => isRunnable(t, focused)));
  const selected = new Map<TestNode, number>();
  const byIndex = new Map(tests.map((t) => [t.index, t]));
  if (run === 'all') for (const t of tests) selected.set(t, 0);
  else {
    for (const entry of run) {
      const t = byIndex.get(entry.index);
      if (t !== undefined) selected.set(t, entry.attempt);
    }
  }

  const collected: CollectedTest[] = [];
  const effectiveOf = new Map<TestNode, Effective>();
  const badDetails = new Map<TestNode, unknown>();
  for (const t of tests) {
    let e: Effective;
    try {
      e = effective(ctx, [...chainOf(t.parent).map((s) => s.details), t.details]);
    } catch (error) {
      badDetails.set(t, error);
      e = { timeoutMs: ctx.timeoutMs, retries: 0 };
    }
    effectiveOf.set(t, e);
    collected.push({
      index: t.index,
      title: t.title,
      titlePath: titlePath(t),
      ...(t.location === undefined ? {} : { location: t.location }),
      retries: e.retries,
      timeoutMs: e.timeoutMs,
    });
  }
  ctx.emit({
    type: 'fileCollected',
    file,
    tests: collected,
    hasOnly: fileHasOnly,
    onlyAt: onlyLocations(root),
  });

  let retire = false;
  const effectiveFor = (t: TestNode) =>
    effectiveOf.get(t) ?? { timeoutMs: ctx.timeoutMs, retries: 0 };
  /** After this attempt, must the rest of the file run in a fresh worker? */
  const needsFreshWorker = (t: TestNode, status: AttemptStatus, attempt: number) =>
    status === 'timedOut' || (status === 'failed' && attempt < effectiveFor(t).retries);

  const reportSkipped = (t: TestNode) => {
    ctx.emit({
      type: 'testEnd',
      file,
      index: t.index,
      result: { attempt: 0, status: 'skipped', durationMs: 0, startTime: Date.now(), errors: [] },
    });
  };

  const runWorkerHook = async (hook: HookNode, name: string, timeoutMs: number) => {
    const label = `a ${hook.kind} hook of ${name}`;
    const setup = await setUpWorkerFixtures(
      ctx.workerPool,
      [{ registry: hook.registry, requested: hook.requested }],
      false,
      ctx.timeoutMs,
      label,
    );
    if (setup !== undefined) return setup;
    const outcome = await withTimeout(async () => {
      const fixtures = await ctx.workerPool.prepare(hook.registry, hook.requested, label);
      await hook.fn(fixtures, ctx.workerInfo);
    }, timeoutMs);
    if (outcome.kind === 'ok') return undefined;
    if (outcome.kind === 'error') return { error: outcome.error, timedOut: false };
    return {
      timedOut: true,
      error: new PrismError({
        code: 'timeout',
        retryable: false,
        message: `The ${hook.kind} hook${where(hook.location)} of ${name} timed out after ${formatDuration(timeoutMs)}. Make it faster, or raise timeoutMs in the config or with test.describe('…', { timeoutMs: 60_000 }, …).`,
        details: { timeoutMs, hook: hook.kind },
      }),
    };
  };

  const runSuite = async (suite: SuiteNode): Promise<void> => {
    const inside = testsIn(suite).filter((t) => selected.has(t));
    if (!inside.some((t) => runnable.has(t))) {
      for (const t of inside) reportSkipped(t);
      return;
    }
    let suiteTimeout = ctx.timeoutMs;
    try {
      suiteTimeout = effective(
        ctx,
        chainOf(suite).map((s) => s.details),
      ).timeoutMs;
    } catch {
      // Reported on each test.
    }
    const name = suite.title === '' ? 'the file' : `describe "${suite.title}"`;
    let beforeAllFailure: StepFailure | undefined;
    for (const hook of suite.hooks.filter((h) => h.kind === 'beforeAll')) {
      beforeAllFailure = await runWorkerHook(hook, name, suiteTimeout);
      if (beforeAllFailure !== undefined) break;
    }
    if (beforeAllFailure === undefined) {
      for (const entry of suite.entries) {
        if (retire) break;
        if (entry.type === 'suite') await runSuite(entry);
        else if (!selected.has(entry)) continue;
        else if (runnable.has(entry)) await runTest(entry);
        else reportSkipped(entry);
      }
    } else {
      const s = serializeError(beforeAllFailure.error);
      const error = {
        ...s,
        message: `A beforeAll hook of ${name} failed, so this test did not run: ${s.message}`,
      };
      const status: AttemptStatus = beforeAllFailure.timedOut ? 'timedOut' : 'failed';
      for (const t of inside) {
        if (!runnable.has(t)) {
          reportSkipped(t);
          continue;
        }
        const attempt = selected.get(t) ?? 0;
        ctx.emit({ type: 'testBegin', file, index: t.index, attempt });
        ctx.emit({
          type: 'testEnd',
          file,
          index: t.index,
          result: { attempt, status, durationMs: 0, startTime: Date.now(), errors: [error] },
        });
        if (needsFreshWorker(t, status, attempt)) retire = true;
      }
    }
    for (const hook of suite.hooks.filter((h) => h.kind === 'afterAll')) {
      const failure = await runWorkerHook(hook, name, suiteTimeout);
      if (failure !== undefined) {
        if (failure.timedOut) retire = true;
        const s = serializeError(failure.error);
        ctx.emit({
          type: 'error',
          file,
          error: {
            ...s,
            message: `An afterAll hook of ${name}${where(hook.location)} failed: ${s.message}`,
          },
        });
      }
    }
  };

  const runTest = async (t: TestNode): Promise<void> => {
    const attempt = selected.get(t) ?? 0;
    const e = effectiveFor(t);
    const bad = badDetails.get(t);
    ctx.emit({ type: 'testBegin', file, index: t.index, attempt });
    const result: AttemptReport =
      bad === undefined
        ? await runAttempt(t, attempt, e)
        : {
            attempt,
            status: 'failed',
            durationMs: 0,
            startTime: Date.now(),
            errors: [serializeError(bad)],
          };
    ctx.emit({ type: 'testEnd', file, index: t.index, result });
    if (bad === undefined && needsFreshWorker(t, result.status, attempt)) retire = true;
  };

  const runAttempt = async (t: TestNode, attempt: number, e: Effective): Promise<AttemptReport> => {
    const startTime = Date.now();
    const started = performance.now();
    const controller = new AbortController();
    const info: TestInfo = {
      title: t.title,
      titlePath: titlePath(t),
      file,
      retry: attempt,
      retries: e.retries,
      timeoutMs: e.timeoutMs,
      workerIndex: ctx.workerInfo.workerIndex,
      ...(ctx.workerInfo.project === undefined ? {} : { project: ctx.workerInfo.project }),
      signal: controller.signal,
    };
    const pool = new FixturePool('test', info, ctx.workerPool);
    const errors: unknown[] = [];
    let status: AttemptStatus = 'passed';
    const chain = chainOf(t.parent);
    const hooksOf = (kind: HookKind, suites: SuiteNode[]) =>
      suites.flatMap((s) => s.hooks.filter((h) => h.kind === kind));
    const timedOut = (message: string, details: Record<string, unknown>) =>
      new PrismError({ code: 'timeout', retryable: false, message, details });
    current.file = file;
    current.index = t.index;
    current.attempt = attempt;
    current.errors = errors;
    current.pool = pool;
    current.lastTitle = t.title;
    const restore = applyAutoWait(e);
    try {
      // Step 0: worker fixtures this attempt needs, each with its own limit.
      const users = [
        ...hooksOf('beforeEach', chain),
        ...hooksOf('afterEach', chain),
        { registry: t.registry, requested: t.requested },
      ].map((u) => ({ registry: u.registry, requested: u.requested }));
      const setup = await setUpWorkerFixtures(
        ctx.workerPool,
        users,
        true,
        ctx.timeoutMs,
        `test "${t.title}"`,
      );
      if (setup !== undefined) {
        status = setup.timedOut ? 'timedOut' : 'failed';
        errors.unshift(setup.error);
      }

      // Phase 1: beforeEach hooks, test fixtures, body.
      let step = 'starting';
      const before =
        setup !== undefined
          ? ({ kind: 'ok' } as const)
          : await withTimeout(async () => {
              for (const hook of hooksOf('beforeEach', chain)) {
                step = `a beforeEach hook${where(hook.location)}`;
                const fixtures = await pool.prepare(hook.registry, hook.requested, step);
                await hook.fn(fixtures, info);
              }
              step = 'setting up fixtures';
              const fixtures = await pool.prepare(t.registry, t.requested, `test "${t.title}"`);
              step = 'the test body';
              await t.fn(fixtures, info);
            }, e.timeoutMs);
      if (before.kind === 'error') {
        status = 'failed';
        errors.unshift(before.error);
      } else if (before.kind === 'timeout') {
        status = 'timedOut';
        const error = timedOut(
          `Test "${t.title}" timed out after ${formatDuration(e.timeoutMs)} while running ${step}. Find what it was waiting for, pass testInfo.signal to act() and expect() so they stop with the test, or raise the limit with test('…', { timeoutMs: ${Math.max(e.timeoutMs * 2, 1_000)} }, …) or the config's timeoutMs.`,
          { timeoutMs: e.timeoutMs, step },
        );
        errors.unshift(error);
        controller.abort(error);
      }

      // Phase 2: afterEach hooks, even after a failure.
      const after = await withTimeout(async () => {
        for (const hook of hooksOf('afterEach', [...chain].reverse())) {
          const label = `an afterEach hook${where(hook.location)}`;
          try {
            const fixtures = await pool.prepare(hook.registry, hook.requested, label);
            await hook.fn(fixtures, info);
          } catch (error) {
            errors.push(error);
          }
        }
      }, e.timeoutMs);
      if (after.kind === 'error') errors.push(after.error);
      if (after.kind === 'timeout') {
        if (status === 'passed') status = 'timedOut';
        errors.push(
          timedOut(
            `afterEach hooks of test "${t.title}" did not finish within ${formatDuration(e.timeoutMs)}. Check hook code that waits for something.`,
            { timeoutMs: e.timeoutMs, step: 'afterEach' },
          ),
        );
      }

      // Phase 3: test fixture teardown, with its own limit.
      let teardownErrors: unknown[] = [];
      const teardown = await withTimeout(async () => {
        teardownErrors = await pool.teardown();
      }, e.timeoutMs);
      errors.push(...teardownErrors);
      if (teardown.kind === 'error') errors.push(teardown.error);
      if (teardown.kind === 'timeout') {
        if (status === 'passed') status = 'timedOut';
        errors.push(
          timedOut(
            `Fixture teardown of test "${t.title}" did not finish within ${formatDuration(e.timeoutMs)}. Check teardown code after "await use(…)", for example closing a session.`,
            { timeoutMs: e.timeoutMs, step: 'teardown' },
          ),
        );
      }
    } finally {
      restore();
      current.index = undefined;
      current.attempt = undefined;
      current.errors = undefined;
      current.pool = undefined;
    }
    if (status === 'passed' && errors.length > 0) status = 'failed';
    return {
      attempt,
      status,
      durationMs: Math.round(performance.now() - started),
      startTime,
      errors: errors.map((error) => serializeError(error)),
    };
  };

  await whileRunning(file, () => runSuite(root));
  return { retire };
}

function testsIn(suite: SuiteNode): TestNode[] {
  return suite.entries.flatMap((e) => (e.type === 'test' ? [e] : testsIn(e)));
}

function hasFocus(suite: SuiteNode): boolean {
  return suite.entries.some((e) => e.mode === 'only' || (e.type === 'suite' && hasFocus(e)));
}

function onlyLocations(suite: SuiteNode): SourceLocation[] {
  return suite.entries.flatMap((e) => [
    ...(e.mode === 'only' && e.location !== undefined ? [e.location] : []),
    ...(e.type === 'suite' ? onlyLocations(e) : []),
  ]);
}

/** Not skipped (itself or a describe around it) and, if the file uses `only`, focused. */
function isRunnable(test: TestNode, focused: boolean): boolean {
  const modes = [test.mode, ...chainOf(test.parent).map((s) => s.mode)];
  if (modes.includes('skip')) return false;
  return !focused || modes.includes('only');
}
