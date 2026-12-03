import { fork, type ChildProcess } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PrismError } from '../driver/errors.js';
import { formatDuration } from '../format-duration.js';
import { maskSecrets, registerSecret } from '../secrets.js';
import { checkTimeout } from '../wait/config.js';
import { DEFAULT_TEST_IGNORE, DEFAULT_TEST_MATCH, findTestFiles, relativeTo } from './glob.js';
import type { CollectedTest, HostMessage, WorkerConfig, WorkerMessage } from './messages.js';
import { serializeError } from './serialize.js';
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

/** Default time limit of a test phase, hook or worker fixture teardown: 30 s. */
export const DEFAULT_TEST_TIMEOUT_MS = 30_000;

/** How long the host waits for a stopped worker to exit before killing it. */
const EXIT_GRACE_MS = 5_000;
/** Added to twice the test timeout before the host kills a worker that stopped answering. */
const WATCHDOG_GRACE_MS = 5_000;
/** How much of a worker's raw stderr is kept for crash reports. */
const STDERR_TAIL = 4_000;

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

/** Node cannot load `.ts` without type stripping, which is off by default before Node 22.18. */
function needsStripFlag(entry: string, files: readonly string[]): boolean {
  const features = process.features as { typescript?: unknown };
  if (features.typescript !== undefined && features.typescript !== false) return false;
  return [entry, ...files].some((f) => /\.[mc]?ts$/.test(f));
}

interface FileState {
  readonly file: string;
  readonly relativeFile: string;
  /** Tests by index, once the worker collected the file. */
  tests?: Map<number, TestEntry>;
  done: boolean;
}

interface TestEntry {
  readonly info: TestCaseInfo;
  readonly attempts: TestAttemptResult[];
  /** Output of the running attempt. */
  stdout: string[];
  stderr: string[];
  running?: { attempt: number; startTime: number; workerIndex: number };
}

interface WorkerHandle {
  readonly index: number;
  readonly child: ChildProcess;
  ready: boolean;
  stopping: boolean;
  stopped: boolean;
  file?: FileState;
  stderrTail: string;
  /** Kills the worker if a test attempt never ends (runner.md §5). */
  watchdog?: NodeJS.Timeout;
  /** Set when the watchdog killed it. */
  hungMs?: number;
}

/**
 * Runs test files in worker processes and reports the results (RUN-1,
 * runner.md). Collects files under `testDir` by glob, keeps this shard,
 * hands files to `workers` child processes as they become idle, retries
 * failed tests, and calls `reporters`. Resolves when every worker has
 * stopped and every reporter's `onEnd` has finished; it rejects only for
 * invalid options. Test failures are in the result, not thrown.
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
  const maxWorkers = checkWhole(
    config.workers ?? Math.max(1, Math.floor(availableParallelism() / 2)),
    'workers',
    1,
    'Use workers: 1 to run files one after another.',
  );
  const shard = config.shard === undefined ? undefined : checkShard(config.shard);
  const secrets = (config.secrets ?? []).filter((s) => typeof s === 'string' && s !== '');
  for (const secret of secrets) registerSecret(secret);
  const reporters = [...(config.reporters ?? [])];
  const testDir = resolve(config.testDir ?? process.cwd());

  let files = await findTestFiles({
    testDir,
    ...(config.testMatch === undefined ? {} : { testMatch: config.testMatch }),
    ...(config.testIgnore === undefined ? {} : { testIgnore: config.testIgnore }),
  });
  const found = files.length;
  if (shard !== undefined) files = files.filter((_, i) => i % shard.total === shard.current - 1);

  const errors: RunError[] = [];
  const fileStates = new Map<string, FileState>(
    files.map((file) => [file, { file, relativeFile: relativeTo(testDir, file), done: false }]),
  );
  const workerCount = Math.min(maxWorkers, files.length);

  // Reporter calls run one after another, in event order.
  let reporting = Promise.resolve();
  const report = (call: (r: Reporter) => void | Promise<void> | undefined): void => {
    reporting = reporting.then(async () => {
      for (const reporter of reporters) {
        try {
          await call(reporter);
        } catch (error) {
          const s = serializeError(error);
          errors.push({ error: { ...s, message: `A reporter failed: ${s.message}` } });
        }
      }
    });
  };
  const addError = (error: SerializedError, file?: string): void => {
    const runError: RunError = maskSecrets({
      error,
      ...(file === undefined ? {} : { file, relativeFile: relativeTo(testDir, file) }),
    });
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
    }),
  );

  if (files.length === 0) {
    const patterns = [config.testMatch ?? DEFAULT_TEST_MATCH].flat().join(', ');
    const ignored = [config.testIgnore ?? DEFAULT_TEST_IGNORE].flat().join(', ');
    addError({
      name: 'PrismError',
      code: 'invalid-request',
      message:
        found > 0 && shard !== undefined
          ? `Shard ${shard.current}/${shard.total} has no test files: only ${found} file(s) were found for ${shard.total} shards. Use fewer shards.`
          : `No test files found in ${testDir} matching ${patterns} (ignoring ${ignored}). Check testDir and testMatch.`,
    });
  } else {
    await runPool();
  }

  await reporting;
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
  };
  report((r) => r.onEnd?.(final));
  await reporting;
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
    const queue = [...files];
    const here = import.meta.url;
    const entry = fileURLToPath(
      new URL(here.endsWith('.ts') ? './worker-entry.ts' : './worker-entry.js', here),
    );
    const execArgv = [
      ...(needsStripFlag(entry, files) ? ['--experimental-strip-types'] : []),
      '--disable-warning=ExperimentalWarning',
      ...(config.execArgv ?? []),
    ];
    let nextIndex = 0;
    const live = new Set<WorkerHandle>();
    let finish!: () => void;
    const finished = new Promise<void>((r) => (finish = r));

    const sendTo = (w: WorkerHandle, message: HostMessage) => {
      try {
        w.child.send(message);
      } catch {
        // The exit handler reports a worker that is gone.
      }
    };

    const dispatch = (w: WorkerHandle) => {
      const file = queue.shift();
      if (file === undefined) {
        if (!w.stopping) {
          w.stopping = true;
          sendTo(w, { type: 'stop' });
        }
        return;
      }
      const state = fileStates.get(file);
      if (state === undefined) return;
      w.file = state;
      sendTo(w, { type: 'runFile', file });
    };

    const spawnWorker = () => {
      const index = nextIndex++;
      const child = fork(entry, [], {
        execArgv,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        serialization: 'advanced',
      });
      const w: WorkerHandle = {
        index,
        child,
        ready: false,
        stopping: false,
        stopped: false,
        stderrTail: '',
      };
      live.add(w);
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (text: string) => rawOutput(w, 'stdout', text));
      child.stderr?.on('data', (text: string) => {
        w.stderrTail = (w.stderrTail + text).slice(-STDERR_TAIL);
        rawOutput(w, 'stderr', text);
      });
      child.on('message', (message: WorkerMessage) => onMessage(w, message));
      child.on('error', (error) => {
        addError(serializeError(error));
      });
      // 'close' comes after the IPC channel and stdio are drained, so every message is in.
      child.on('close', (code, signal) => onExit(w, code, signal));
      const workerConfig: WorkerConfig = {
        workerIndex: index,
        timeoutMs,
        retries,
        secrets,
        ...(config.actionTimeoutMs === undefined
          ? {}
          : { actionTimeoutMs: config.actionTimeoutMs }),
        ...(config.expectTimeoutMs === undefined
          ? {}
          : { expectTimeoutMs: config.expectTimeoutMs }),
      };
      sendTo(w, { type: 'init', config: workerConfig });
    };

    const rawOutput = (w: WorkerHandle, stream: 'stdout' | 'stderr', text: string) => {
      const output: TestOutput = maskSecrets({
        stream,
        text,
        ...(w.file === undefined ? {} : { file: w.file.file }),
      });
      report((r) => r.onOutput?.(output));
    };

    const onMessage = (w: WorkerHandle, message: WorkerMessage) => {
      const state =
        'file' in message && message.file !== undefined ? fileStates.get(message.file) : undefined;
      switch (message.type) {
        case 'ready':
          w.ready = true;
          dispatch(w);
          return;
        case 'fileCollected': {
          if (state === undefined) return;
          state.tests = new Map(message.tests.map((t) => [t.index, newEntry(state, t)] as const));
          if (message.hasOnly && config.forbidOnly === true) {
            const at = message.onlyAt.map((l) => `line ${l.line}`).join(', ');
            addError(
              {
                name: 'PrismError',
                code: 'invalid-request',
                message: `${state.relativeFile} uses test.only or test.describe.only${at === '' ? '' : ` (${at})`}, but forbidOnly is set. Remove the .only before committing; it would silently skip the other tests.`,
              },
              state.file,
            );
          }
          return;
        }
        case 'testBegin': {
          const entry = state?.tests?.get(message.index);
          if (entry === undefined) return;
          entry.stdout = [];
          entry.stderr = [];
          entry.running = { attempt: message.attempt, startTime: Date.now(), workerIndex: w.index };
          armWatchdog(w, entry.info.timeoutMs);
          const attempt = message.attempt;
          report((r) => r.onTestBegin?.(entry.info, attempt));
          return;
        }
        case 'testEnd': {
          const entry = state?.tests?.get(message.index);
          if (entry === undefined) return;
          const attempt: TestAttemptResult = {
            ...message.result,
            workerIndex: w.index,
            stdout: entry.stdout,
            stderr: entry.stderr,
          };
          entry.attempts.push(attempt);
          entry.stdout = [];
          entry.stderr = [];
          entry.running = undefined;
          clearTimeout(w.watchdog);
          report((r) => r.onTestEnd?.(entry.info, attempt));
          return;
        }
        case 'output': {
          const entry = message.index === undefined ? undefined : state?.tests?.get(message.index);
          if (entry !== undefined) entry[message.stream].push(message.text);
          const output: TestOutput = {
            stream: message.stream,
            text: message.text,
            ...(entry === undefined
              ? {}
              : { testId: entry.info.id, attempt: message.attempt ?? 0 }),
            ...(state === undefined ? {} : { file: state.file }),
          };
          report((r) => r.onOutput?.(output));
          return;
        }
        case 'error':
          addError(message.error, message.file);
          return;
        case 'fileDone':
          if (state !== undefined) state.done = true;
          w.file = undefined;
          dispatch(w);
          return;
        case 'stopped': {
          w.stopped = true;
          const timer = setTimeout(() => w.child.kill('SIGKILL'), EXIT_GRACE_MS);
          timer.unref();
          w.child.once('close', () => clearTimeout(timer));
          return;
        }
      }
    };

    /**
     * Each phase of an attempt has its own time limit inside the worker, so an attempt
     * that has not ended after both phases and a grace period means the worker's event
     * loop is blocked (for example a synchronous endless loop): kill it.
     */
    const armWatchdog = (w: WorkerHandle, testTimeoutMs: number) => {
      clearTimeout(w.watchdog);
      if (testTimeoutMs === 0) return;
      const limit = 2 * testTimeoutMs + WATCHDOG_GRACE_MS;
      w.watchdog = setTimeout(() => {
        w.hungMs = limit;
        w.child.kill('SIGKILL');
      }, limit);
      w.watchdog.unref();
    };

    const onExit = (w: WorkerHandle, code: number | null, signal: NodeJS.Signals | null) => {
      live.delete(w);
      clearTimeout(w.watchdog);
      if (!w.stopped && !(w.stopping && code === 0)) {
        const how =
          w.hungMs !== undefined
            ? `killed after ${formatDuration(w.hungMs)} without an answer: the test blocked the worker's event loop, for example with a synchronous endless loop`
            : signal === null
              ? `exit code ${String(code)}`
              : `signal ${signal}`;
        const tail = maskSecrets(w.stderrTail.trim());
        const stderr = tail === '' ? '' : ` Its last stderr output:\n${tail}`;
        const state = w.file;
        if (state === undefined) {
          addError({
            name: 'PrismError',
            code: 'agent-crashed',
            message: `Worker ${w.index} exited unexpectedly (${how}) ${w.ready ? 'between files' : 'before it was ready'}.${stderr}`,
          });
        } else {
          failRemaining(state, w, how, stderr);
        }
        // Replace a worker that died while working, but not one that never started:
        // its replacement would most likely fail the same way.
        if (w.ready && queue.length > 0) spawnWorker();
      }
      if (live.size === 0) {
        for (const file of queue.splice(0)) {
          addError(
            {
              name: 'PrismError',
              code: 'agent-crashed',
              message:
                'This file did not run: no worker process could be started. See the earlier errors.',
            },
            file,
          );
        }
        finish();
      }
    };

    const failRemaining = (state: FileState, w: WorkerHandle, how: string, stderr: string) => {
      state.done = true;
      if (state.tests === undefined) {
        addError(
          {
            name: 'PrismError',
            code: 'agent-crashed',
            message: `The worker process exited unexpectedly (${how}) while loading this file. A top-level call to process.exit() or a crash in Node.js can cause this.${stderr}`,
          },
          state.file,
        );
        return;
      }
      for (const entry of state.tests.values()) {
        const ended = entry.attempts.length > 0 && entry.running === undefined;
        if (ended) continue;
        const running = entry.running;
        const message =
          running === undefined
            ? `Not run: the worker running this file exited unexpectedly (${how}) before this test started.`
            : w.hungMs !== undefined
              ? `The worker process was ${how}. Look for a loop that never awaits in this test, its hooks or fixtures.${stderr}`
              : `The worker process exited unexpectedly (${how}) while this test was running. The test (or code it called) may have called process.exit(), run out of memory or crashed Node.js.${stderr}`;
        const attempt: TestAttemptResult = {
          attempt: running?.attempt ?? 0,
          status: 'failed',
          durationMs: running === undefined ? 0 : Date.now() - running.startTime,
          startTime: running?.startTime ?? Date.now(),
          errors: [{ name: 'PrismError', code: 'agent-crashed', message }],
          workerIndex: w.index,
          stdout: entry.stdout,
          stderr: entry.stderr,
        };
        entry.attempts.push(attempt);
        entry.running = undefined;
        const info = entry.info;
        report((r) => r.onTestEnd?.(info, attempt));
      }
    };

    const newEntry = (state: FileState, t: CollectedTest): TestEntry => ({
      info: {
        id: `${state.relativeFile}#${t.index}`,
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

    for (let i = 0; i < workerCount; i++) spawnWorker();
    await finished;
  }
}

function outcomeOf(attempts: readonly TestAttemptResult[]): TestOutcome {
  const last = attempts[attempts.length - 1];
  // No attempt at all should not happen (a crash fails the rest of the file); never hide it as a pass.
  if (last === undefined) return 'failed';
  if (last.status === 'skipped') return 'skipped';
  if (last.status === 'passed') return attempts.length > 1 ? 'flaky' : 'passed';
  return 'failed';
}
