import { PrismError } from '../driver/errors.js';
import { formatDuration } from '../format-duration.js';
import { setAutoWaitDefaults, type AutoWaitDefaults } from '../wait/config.js';
import { whileRunning, type HookKind, type SuiteNode, type TestNode } from './collect.js';
import { FixturePool } from './fixtures.js';
import type { AttemptReport, CollectedTest, WorkerMessage } from './messages.js';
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
  readonly emit: (message: WorkerMessage) => void;
}

/** What is running right now, for output attribution and unhandled errors. */
export interface Current {
  file?: string;
  index?: number;
  attempt?: number;
  /** Errors of the running attempt; an unhandled error is added here. */
  errors?: unknown[];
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

function effectiveFor(ctx: ExecContext, test: TestNode): Effective {
  return effective(ctx, [...chainOf(test.parent).map((s) => s.details), test.details]);
}

function titlePath(test: TestNode): string[] {
  return [
    ...chainOf(test.parent)
      .map((s) => s.title)
      .filter((t) => t !== ''),
    test.title,
  ];
}

/** Runs `run` with a time limit; `0` means none. Never rejects. */
async function withTimeout(
  run: () => Promise<void>,
  timeoutMs: number,
): Promise<{ kind: 'ok' } | { kind: 'error'; error: unknown } | { kind: 'timeout' }> {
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

/**
 * Runs the tests of one collected file (runner.md §4) and reports through
 * `ctx.emit`. Never rejects: failures become test results or `error`
 * messages.
 */
export async function runFile(
  file: string,
  root: SuiteNode,
  tests: readonly TestNode[],
  ctx: ExecContext,
  current: Current,
): Promise<void> {
  const focused = hasFocus(root);
  const runnable = new Set(tests.filter((t) => isRunnable(t, focused)));

  const collected: CollectedTest[] = [];
  const effectiveOf = new Map<TestNode, Effective>();
  const badDetails = new Map<TestNode, unknown>();
  for (const t of tests) {
    let e: Effective;
    try {
      e = effectiveFor(ctx, t);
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
    hasOnly: focused,
    onlyAt: onlyLocations(root),
  });

  const runSuite = async (suite: SuiteNode): Promise<void> => {
    const inside = testsIn(suite);
    if (!inside.some((t) => runnable.has(t))) {
      for (const t of inside) reportSkipped(t);
      return;
    }
    const suiteEffective = (() => {
      try {
        return effective(
          ctx,
          chainOf(suite).map((s) => s.details),
        );
      } catch {
        return { timeoutMs: ctx.timeoutMs, retries: 0 };
      }
    })();
    const name = suite.title === '' ? 'the file' : `describe "${suite.title}"`;
    let beforeAllError: unknown;
    for (const hook of suite.hooks.filter((h) => h.kind === 'beforeAll')) {
      const error = await runWorkerHook(hook, name, suiteEffective.timeoutMs);
      if (error !== undefined) {
        beforeAllError = error;
        break;
      }
    }
    if (beforeAllError === undefined) {
      for (const entry of suite.entries) {
        if (entry.type === 'suite') await runSuite(entry);
        else if (runnable.has(entry)) await runTest(entry);
        else reportSkipped(entry);
      }
    } else {
      const s = serializeError(beforeAllError);
      const error = {
        ...s,
        message: `A beforeAll hook of ${name} failed, so this test did not run: ${s.message}`,
      };
      for (const t of inside) {
        if (!runnable.has(t)) {
          reportSkipped(t);
          continue;
        }
        const startTime = Date.now();
        ctx.emit({ type: 'testBegin', file, index: t.index, attempt: 0 });
        ctx.emit({
          type: 'testEnd',
          file,
          index: t.index,
          result: { attempt: 0, status: 'failed', durationMs: 0, startTime, errors: [error] },
        });
      }
    }
    for (const hook of suite.hooks.filter((h) => h.kind === 'afterAll')) {
      const error = await runWorkerHook(hook, name, suiteEffective.timeoutMs);
      if (error !== undefined) {
        const s = serializeError(error);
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

  const runWorkerHook = async (
    hook: SuiteNode['hooks'][number],
    name: string,
    timeoutMs: number,
  ): Promise<unknown> => {
    const label = `a ${hook.kind} hook of ${name}`;
    const outcome = await withTimeout(async () => {
      const fixtures = await ctx.workerPool.prepare(hook.registry, hook.requested, label);
      await hook.fn(fixtures, ctx.workerInfo);
    }, timeoutMs);
    if (outcome.kind === 'ok') return undefined;
    if (outcome.kind === 'error') return outcome.error;
    return new PrismError({
      code: 'timeout',
      retryable: false,
      message: `The ${hook.kind} hook${where(hook.location)} of ${name} timed out after ${formatDuration(timeoutMs)}. Make it faster, or raise timeoutMs in the config or with test.describe('…', { timeoutMs: 60_000 }, …).`,
      details: { timeoutMs, hook: hook.kind },
    });
  };

  const reportSkipped = (t: TestNode) => {
    ctx.emit({
      type: 'testEnd',
      file,
      index: t.index,
      result: { attempt: 0, status: 'skipped', durationMs: 0, startTime: Date.now(), errors: [] },
    });
  };

  const runTest = async (t: TestNode): Promise<void> => {
    const e = effectiveOf.get(t) ?? { timeoutMs: ctx.timeoutMs, retries: 0 };
    const bad = badDetails.get(t);
    for (let attempt = 0; attempt <= e.retries; attempt++) {
      ctx.emit({ type: 'testBegin', file, index: t.index, attempt });
      const result =
        bad === undefined
          ? await runAttempt(t, attempt, e)
          : {
              attempt,
              status: 'failed' as const,
              durationMs: 0,
              startTime: Date.now(),
              errors: [serializeError(bad)],
            };
      ctx.emit({ type: 'testEnd', file, index: t.index, result });
      if (result.status === 'passed') break;
    }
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
      signal: controller.signal,
    };
    const pool = new FixturePool('test', info, ctx.workerPool);
    const errors: unknown[] = [];
    let status: AttemptStatus = 'passed';
    const chain = chainOf(t.parent);
    const hooksOf = (kind: HookKind, suites: SuiteNode[]) =>
      suites.flatMap((s) => s.hooks.filter((h) => h.kind === kind));
    current.file = file;
    current.index = t.index;
    current.attempt = attempt;
    current.errors = errors;
    const restore = applyAutoWait(e);
    try {
      let step = 'starting';
      const before = await withTimeout(async () => {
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
        const error = new PrismError({
          code: 'timeout',
          retryable: false,
          message: `Test "${t.title}" timed out after ${formatDuration(e.timeoutMs)} while running ${step}. Find what it was waiting for, pass testInfo.signal to act() and expect() so they stop with the test, or raise the limit with test('…', { timeoutMs: ${Math.max(e.timeoutMs * 2, 1_000)} }, …) or the config's timeoutMs.`,
          details: { timeoutMs: e.timeoutMs, step },
        });
        errors.unshift(error);
        controller.abort(error);
      }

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
        errors.push(...(await pool.teardown()));
      }, e.timeoutMs);
      if (after.kind === 'error') errors.push(after.error);
      if (after.kind === 'timeout') {
        errors.push(
          new PrismError({
            code: 'timeout',
            retryable: false,
            message: `afterEach hooks and fixture teardown of test "${t.title}" did not finish within ${formatDuration(e.timeoutMs)}. Check teardown code that waits for something, for example closing a session.`,
            details: { timeoutMs: e.timeoutMs },
          }),
        );
      }
    } finally {
      restore();
      current.index = undefined;
      current.attempt = undefined;
      current.errors = undefined;
    }
    if (status === 'passed' && errors.length > 0) status = 'failed';
    return {
      attempt,
      status,
      durationMs: Math.round(performance.now() - started),
      startTime,
      errors: errors.map(serializeError),
    };
  };

  await whileRunning(file, () => runSuite(root));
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
