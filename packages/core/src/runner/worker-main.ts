/**
 * The worker process (runner.md §5): runs the files the host sends, one at a
 * time, and reports over IPC. Loaded by `worker-entry`.
 */
import { ChildProcess, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { formatDuration } from '../format-duration.js';
import { setLaunchDefaults } from '../launch/options.js';
import { globalSecrets } from '../secrets.js';
import { setAutoWaitDefaults } from '../wait/config.js';
import { collectFile } from './collect.js';
import { runFile, withTimeout, type Current } from './execute.js';
import { FixturePool } from './fixtures.js';
import type { HostMessage, JobEntry, WorkerConfig, WorkerMessage } from './messages.js';
import { serializeError } from './serialize.js';
import type { WorkerInfo } from './types.js';

/**
 * Sends a message to the host. Messages are never masked as a whole: routing
 * fields must stay intact. Free text (errors, output) is masked where it is
 * made (runner.md §7).
 */
const send = (message: WorkerMessage, sent?: () => void): void => {
  try {
    if (sent === undefined) process.send?.(message);
    else process.send?.(message, undefined, undefined, sent);
  } catch {
    // The host is gone; the disconnect handler ends this process.
    sent?.();
  }
};

if (process.send === undefined) {
  throw new Error(
    'The Prism worker must be started by runTests() with an IPC channel; it cannot run on its own.',
  );
}

/**
 * Child processes that tests started (browsers, emulators, servers), tracked so
 * they never outlive this worker (runner.md §5). Every `spawn`, `exec`,
 * `execFile` and `fork` goes through `ChildProcess.prototype.spawn`.
 */
const children = new Set<ChildProcess>();
const proto = ChildProcess.prototype as unknown as { spawn: (...args: unknown[]) => unknown };
const originalSpawn = proto.spawn;
proto.spawn = function (this: ChildProcess, ...args: unknown[]): unknown {
  const result = originalSpawn.apply(this, args);
  if (this.pid !== undefined) {
    children.add(this);
    this.once('exit', () => children.delete(this));
  }
  return result;
};

/**
 * Kills every child this worker started and, on Windows, its whole tree
 * (`taskkill /T` must run while the parent still exists, so it cannot be left
 * to the host). Synchronous, so it also works in an 'exit' handler.
 */
function killChildren(): void {
  for (const child of children) {
    const pid = child.pid;
    if (pid === undefined) continue;
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
      continue;
    }
    for (const target of [-pid, pid]) {
      try {
        // -pid: the child leads its own group (detached); pid: it does not.
        process.kill(target, 'SIGKILL');
      } catch {
        // Not a group leader, or already gone.
      }
    }
  }
  children.clear();
}
process.on('exit', killChildren);

/** How long a worker whose host is gone may spend on teardown before it kills everything. */
const ORPHAN_TEARDOWN_MS = 2_000;

/**
 * The host died, was killed, or cancelled the run: tear down the running test's
 * fixtures and the worker fixtures (bounded), then kill everything this worker
 * started. On POSIX the worker leads its own process group (the host starts it
 * detached), so killing the group also reaches grandchildren it does not know.
 */
/**
 * Ctrl+C in a Windows console reaches every process attached to it, workers
 * included, and Node's default would end a worker before the host can cancel
 * gracefully. The host owns cancellation (it disconnects workers, which then
 * tear down below), so a worker ignores SIGINT. On POSIX workers lead their own
 * process group and do not get the terminal's SIGINT anyway.
 */
process.on('SIGINT', () => undefined);

process.on('disconnect', () => {
  void (async () => {
    const pools = [current.pool, workerPool].filter((p) => p !== undefined);
    await withTimeout(async () => {
      for (const pool of pools) await pool.teardown();
    }, ORPHAN_TEARDOWN_MS);
    killChildren();
    if (process.platform !== 'win32') {
      try {
        process.kill(-process.pid, 'SIGKILL');
      } catch {
        // Not a group leader: only this process exits below.
      }
    }
    process.exit(1);
  })();
});

const secrets = globalSecrets();
// Secrets registered here (by act(), or by the test) also reach the host, which masks
// raw output and crash reports with them.
secrets.onAdd((text) => send({ type: 'secret', text }));
secrets.onAddCookie((name, value) => send({ type: 'cookie', name, value }));
// The host warns once per run (runner.md §7, P0-32).
secrets.onCookieCapReached(() => send({ type: 'cookieCap' }));

const current: Current = {};
let config: WorkerConfig | undefined;
let workerPool: FixturePool | undefined;
const imported = new Set<string>();

// Capture output, attributed to the running test, and keep it off the host's terminal.
for (const stream of ['stdout', 'stderr'] as const) {
  const target = process[stream];
  target.write = ((chunk: unknown, encoding?: unknown, callback?: unknown): boolean => {
    const text =
      typeof chunk === 'string'
        ? chunk
        : Buffer.from(chunk as Uint8Array).toString(
            typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8',
          );
    const done = typeof encoding === 'function' ? encoding : callback;
    // The callback runs once the host has the text, so
    // `process.stderr.write(msg, () => process.exit(1))` does not lose `msg`.
    send(
      {
        type: 'output',
        stream,
        text: secrets.mask(text),
        ...(current.file === undefined ? {} : { file: current.file }),
        ...(current.index === undefined ? {} : { index: current.index, attempt: current.attempt }),
      },
      typeof done === 'function' ? () => (done as () => void)() : undefined,
    );
    return true;
  }) as typeof target.write;
}

const unhandled = (error: unknown): void => {
  if (current.errors !== undefined) {
    current.errors.push(error);
    return;
  }
  // Nothing is running: most likely left over from a test that already ended.
  const s = serializeError(error);
  send({
    type: 'error',
    error: {
      ...s,
      message:
        current.lastTitle === undefined
          ? `Unhandled error outside any test: ${s.message}`
          : `Unhandled error after test "${current.lastTitle}" ended (it may have left work running): ${s.message}`,
    },
    ...(current.file === undefined ? {} : { file: current.file }),
  });
};
process.on('unhandledRejection', unhandled);
process.on('uncaughtException', unhandled);

async function runOne(
  file: string,
  run: 'all' | readonly JobEntry[],
  c: WorkerConfig,
  pool: FixturePool,
): Promise<boolean> {
  current.file = file;
  current.lastTitle = undefined;
  // A file this process already imported is cached by Node: import a fresh copy.
  const url = pathToFileURL(file);
  if (imported.has(file)) url.search = `prism-run=${imported.size}`;
  imported.add(file);
  let collected: Awaited<ReturnType<typeof collectFile>> | undefined;
  const loading = await withTimeout(async () => {
    collected = await collectFile(file, () => import(url.href));
  }, c.timeoutMs);
  if (loading.kind !== 'ok' || collected === undefined) {
    const s =
      loading.kind === 'error'
        ? serializeError(loading.error)
        : {
            name: 'PrismError',
            code: 'timeout',
            message: `it did not finish within ${formatDuration(c.timeoutMs)}. Look for a top-level await that never settles.`,
          };
    const hint =
      s.code === 'ERR_UNKNOWN_FILE_EXTENSION' && /\.[mc]?ts$/.test(file)
        ? ' Node.js is not stripping TypeScript types in the workers: remove --no-experimental-strip-types from the Node flags, or pass execArgv: ["--experimental-strip-types"].'
        : '';
    send({
      type: 'error',
      file,
      error: { ...s, message: `Could not load the test file: ${s.message}${hint}` },
    });
    // A hanging import keeps running: do not reuse this process.
    return loading.kind === 'timeout';
  }
  const { retire } = await runFile(
    file,
    collected.root,
    collected.tests,
    {
      workerInfo: workerInfoOf(c),
      workerPool: pool,
      timeoutMs: c.timeoutMs,
      retries: c.retries,
      ...(c.grep === undefined ? {} : { grep: new RegExp(c.grep.source, c.grep.flags) }),
      emit: send,
    },
    current,
    run,
  );
  return retire;
}

function workerInfoOf(c: WorkerConfig): WorkerInfo {
  return { workerIndex: c.workerIndex, ...(c.project === undefined ? {} : { project: c.project }) };
}

async function stop(c: WorkerConfig, pool: FixturePool): Promise<void> {
  current.file = undefined;
  let errors: unknown[] = [];
  const outcome = await withTimeout(async () => {
    errors = await pool.teardown();
  }, c.timeoutMs);
  if (outcome.kind === 'timeout') {
    send({
      type: 'error',
      error: {
        name: 'PrismError',
        code: 'timeout',
        message: `Worker fixtures of worker ${c.workerIndex} did not finish their teardown within ${formatDuration(c.timeoutMs)}. Check teardown code after "await use(…)" in worker fixtures.`,
      },
    });
  }
  if (outcome.kind === 'error') errors.push(outcome.error);
  for (const error of errors) {
    const s = serializeError(error);
    send({
      type: 'error',
      error: { ...s, message: `Worker fixture teardown failed: ${s.message}` },
    });
  }
  process.send?.({ type: 'stopped' } satisfies WorkerMessage, () => process.exit(0));
}

let queue = Promise.resolve();
process.on('message', (message: HostMessage) => {
  queue = queue.then(async () => {
    if (message.type === 'init') {
      config = message.config;
      for (const secret of config.secrets) secrets.add(secret);
      secrets.setMaxCookiePairs(config.maxCookiePairs);
      const changes: { actionTimeoutMs?: number; expectTimeoutMs?: number } = {};
      if (config.actionTimeoutMs !== undefined) changes.actionTimeoutMs = config.actionTimeoutMs;
      if (config.expectTimeoutMs !== undefined) changes.expectTimeoutMs = config.expectTimeoutMs;
      setAutoWaitDefaults(changes);
      if (config.use !== undefined) setLaunchDefaults(config.use);
      workerPool = new FixturePool('worker', workerInfoOf(config));
      if (config.heartbeatMs > 0) {
        // Proof that the event loop is not blocked (runner.md §5, watchdog).
        setInterval(() => send({ type: 'alive' }), config.heartbeatMs).unref();
      }
      send({ type: 'ready' });
    } else if (config !== undefined && workerPool !== undefined) {
      if (message.type === 'runFile') {
        const retire = await runOne(message.file, message.run, config, workerPool);
        current.file = undefined;
        send({ type: 'fileDone', file: message.file, retire });
      } else {
        await stop(config, workerPool);
      }
    }
  });
});
