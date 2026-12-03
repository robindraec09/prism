/**
 * The worker process (runner.md §5): runs the files the host sends, one at a
 * time, and reports over IPC. Loaded by `worker-entry`.
 */
import { pathToFileURL } from 'node:url';

import { maskSecrets, registerSecret } from '../secrets.js';
import { setAutoWaitDefaults } from '../wait/config.js';
import { collectFile } from './collect.js';
import { runFile, type Current } from './execute.js';
import { FixturePool } from './fixtures.js';
import type { HostMessage, WorkerConfig, WorkerMessage } from './messages.js';
import { serializeError } from './serialize.js';

const send = (message: WorkerMessage): void => {
  try {
    process.send?.(maskSecrets(message));
  } catch {
    // The host is gone; it reports this worker as exited.
  }
};

if (process.send === undefined) {
  throw new Error(
    'The Prism worker must be started by runTests() with an IPC channel; it cannot run on its own.',
  );
}

const current: Current = {};
let config: WorkerConfig | undefined;
let workerPool: FixturePool | undefined;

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
    send({
      type: 'output',
      stream,
      text,
      ...(current.file === undefined ? {} : { file: current.file }),
      ...(current.index === undefined ? {} : { index: current.index, attempt: current.attempt }),
    });
    const done = typeof encoding === 'function' ? encoding : callback;
    if (typeof done === 'function') queueMicrotask(() => (done as () => void)());
    return true;
  }) as typeof target.write;
}

const unhandled = (error: unknown): void => {
  if (current.errors !== undefined) {
    current.errors.push(error);
    return;
  }
  send({
    type: 'error',
    error: serializeError(error),
    ...(current.file === undefined ? {} : { file: current.file }),
  });
};
process.on('unhandledRejection', unhandled);
process.on('uncaughtException', unhandled);

async function runOne(file: string, c: WorkerConfig, pool: FixturePool): Promise<void> {
  current.file = file;
  let collected;
  try {
    collected = await collectFile(file, () => import(pathToFileURL(file).href));
  } catch (error) {
    const s = serializeError(error);
    send({
      type: 'error',
      file,
      error: { ...s, message: `Could not load the test file: ${s.message}` },
    });
    return;
  }
  await runFile(
    file,
    collected.root,
    collected.tests,
    {
      workerInfo: { workerIndex: c.workerIndex },
      workerPool: pool,
      timeoutMs: c.timeoutMs,
      retries: c.retries,
      emit: send,
    },
    current,
  );
}

async function stop(c: WorkerConfig, pool: FixturePool): Promise<void> {
  current.file = undefined;
  const teardown = pool.teardown();
  let timer: NodeJS.Timeout | undefined;
  const limit =
    c.timeoutMs === 0
      ? new Promise<never>(() => undefined)
      : new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), c.timeoutMs);
        });
  const outcome = await Promise.race([teardown, limit]);
  clearTimeout(timer);
  if (outcome === 'timeout') {
    send({
      type: 'error',
      error: {
        name: 'PrismError',
        code: 'timeout',
        message: `Worker fixtures of worker ${c.workerIndex} did not finish their teardown within ${c.timeoutMs} ms. Check teardown code after "await use(…)" in worker fixtures.`,
      },
    });
  } else {
    for (const error of outcome) {
      const s = serializeError(error);
      send({
        type: 'error',
        error: { ...s, message: `Worker fixture teardown failed: ${s.message}` },
      });
    }
  }
  process.send?.({ type: 'stopped' } satisfies WorkerMessage, () => process.exit(0));
}

let queue = Promise.resolve();
process.on('message', (message: HostMessage) => {
  queue = queue.then(async () => {
    if (message.type === 'init') {
      config = message.config;
      for (const secret of config.secrets) registerSecret(secret);
      const changes: { actionTimeoutMs?: number; expectTimeoutMs?: number } = {};
      if (config.actionTimeoutMs !== undefined) changes.actionTimeoutMs = config.actionTimeoutMs;
      if (config.expectTimeoutMs !== undefined) changes.expectTimeoutMs = config.expectTimeoutMs;
      setAutoWaitDefaults(changes);
      workerPool = new FixturePool('worker', { workerIndex: config.workerIndex });
      send({ type: 'ready' });
    } else if (config !== undefined && workerPool !== undefined) {
      if (message.type === 'runFile') {
        await runOne(message.file, config, workerPool);
        current.file = undefined;
        send({ type: 'fileDone', file: message.file });
      } else {
        await stop(config, workerPool);
      }
    }
  });
});
