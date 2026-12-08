import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { PrismError } from '../driver/errors.js';
import { appFixture, type BuiltinFixtures } from '../launch/fixture.js';
import {
  defineFixtures,
  requestedFixtures,
  type FixtureRegistry,
  type Requested,
} from './fixtures.js';
import type { SourceLocation, TestDetails, TestInfo, WorkerInfo } from './types.js';

/** `normal`, focused with `.only`, or skipped with `.skip`. */
export type Mode = 'normal' | 'only' | 'skip';

export type HookKind = 'beforeEach' | 'afterEach' | 'beforeAll' | 'afterAll';

export interface HookNode {
  readonly kind: HookKind;
  readonly fn: (fixtures: Record<string, unknown>, info: TestInfo | WorkerInfo) => unknown;
  readonly registry: FixtureRegistry;
  readonly requested: Requested;
  readonly location: SourceLocation | undefined;
}

export interface TestNode {
  readonly type: 'test';
  readonly title: string;
  readonly fn: (fixtures: Record<string, unknown>, info: TestInfo) => unknown;
  readonly details: TestDetails;
  readonly mode: Mode;
  readonly registry: FixtureRegistry;
  readonly requested: Requested;
  readonly location: SourceLocation | undefined;
  readonly parent: SuiteNode;
  /** Declaration order in the file, from 0. */
  readonly index: number;
}

export interface SuiteNode {
  readonly type: 'suite';
  /** `''` for the file's root suite. */
  readonly title: string;
  readonly details: TestDetails;
  readonly mode: Mode;
  readonly parent: SuiteNode | undefined;
  readonly entries: (TestNode | SuiteNode)[];
  readonly hooks: HookNode[];
  readonly location: SourceLocation | undefined;
}

/** What `test()` and friends write into while a file is imported. */
export interface Collector {
  readonly file: string;
  /** `file` with symlinks resolved: ESM stack traces show this one (macOS temp dirs). */
  readonly realFile: string;
  readonly root: SuiteNode;
  current: SuiteNode;
  tests: TestNode[];
  /** Set while tests run: declaring tests then is a mistake. */
  closed: boolean;
}

const COLLECTOR = Symbol.for('prismtest.runner.collector');

type GlobalWithCollector = typeof globalThis & { [COLLECTOR]?: Collector };

export function newSuite(
  title: string,
  parent: SuiteNode | undefined,
  details: TestDetails = {},
  mode: Mode = 'normal',
  location?: SourceLocation,
): SuiteNode {
  return { type: 'suite', title, details, mode, parent, entries: [], hooks: [], location };
}

/**
 * Imports one test file (via `load`) with a collector installed on
 * `globalThis`, so `test()` calls from any copy of core land in its tree.
 */
export async function collectFile(
  file: string,
  load: () => unknown,
): Promise<{ root: SuiteNode; tests: TestNode[] }> {
  const g = globalThis as GlobalWithCollector;
  const previous = g[COLLECTOR];
  const root = newSuite('', undefined);
  const collector: Collector = {
    file,
    realFile: realPath(file),
    root,
    current: root,
    tests: [],
    closed: false,
  };
  g[COLLECTOR] = collector;
  try {
    await load();
  } finally {
    collector.closed = true;
    g[COLLECTOR] = previous;
  }
  return { root, tests: collector.tests };
}

/**
 * Runs `fn` (the tests of `file`) with a closed collector installed, so a
 * `test()` call inside a test or hook explains that it is too late.
 */
export async function whileRunning<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const g = globalThis as GlobalWithCollector;
  const previous = g[COLLECTOR];
  const root = newSuite('', undefined);
  g[COLLECTOR] = { file, realFile: file, root, current: root, tests: [], closed: true };
  try {
    return await fn();
  } finally {
    g[COLLECTOR] = previous;
  }
}

function activeCollector(what: string): Collector {
  const collector = (globalThis as GlobalWithCollector)[COLLECTOR];
  if (collector === undefined || collector.closed) {
    throw new PrismError({
      code: 'invalid-request',
      message:
        collector === undefined
          ? `${what} was called outside a test file that the Prism runner is loading. Declare tests at the top level of a test file (or inside test.describe) and run the file with runTests() (the "prism test" command arrives with P0-08); importing a test file directly does not run it.`
          : `${what} was called while tests were already running (for example inside a test or a hook). Declare tests and hooks at the top level of the file or inside test.describe().`,
    });
  }
  return collector;
}

/** The call site of a `test()`/`describe()`/hook call inside the collected file. */
function realPath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

function callSite(collector: Collector): SourceLocation | undefined {
  const { file, realFile } = collector;
  const stack = new Error().stack ?? '';
  for (const line of stack.split('\n')) {
    const m = /\(?((?:file:\/\/)?[^\s()]+?):(\d+):(\d+)\)?\s*$/.exec(line.trim());
    if (m === null) continue;
    let path = m[1] ?? '';
    if (path.startsWith('file://')) {
      try {
        path = fileURLToPath(path);
      } catch {
        continue;
      }
    }
    if (path === file || path === realFile) {
      return { file, line: Number(m[2]), column: Number(m[3]) };
    }
  }
  return undefined;
}

type Fn = (...args: never[]) => unknown;

function checkTitle(title: unknown, what: string): string {
  if (typeof title !== 'string') {
    throw new PrismError({
      code: 'invalid-request',
      message: `${what} needs a title string first, but got ${typeof title}. Write ${what}('does something', async () => { … }).`,
    });
  }
  return title;
}

function parseArgs(
  what: string,
  title: unknown,
  second: unknown,
  third: unknown,
): { title: string; details: TestDetails; fn: Fn } {
  const t = checkTitle(title, what);
  const details = typeof second === 'function' ? {} : second;
  const fn = typeof second === 'function' ? second : third;
  if (typeof fn !== 'function') {
    throw new PrismError({
      code: 'invalid-request',
      message: `${what}("${t}") needs a function, but got ${typeof fn}. Write ${what}("${t}", async () => { … }), or ${what}("${t}", { timeoutMs: 60_000 }, async () => { … }).`,
    });
  }
  if (typeof details !== 'object' || details === null) {
    throw new PrismError({
      code: 'invalid-request',
      message: `${what}("${t}") got ${String(details)} as details. Pass an object such as { timeoutMs: 60_000, retries: 2 }.`,
    });
  }
  return { title: t, details: details as TestDetails, fn: fn as Fn };
}

/**
 * The body of a test: its fixtures (destructure the ones you need) and the
 * running attempt's {@link TestInfo}.
 *
 * @example
 * ```ts
 * import type { TestBody } from '@prismtest/core';
 *
 * const body: TestBody<{ cart: string[] }> = async ({ cart }, testInfo) => {
 *   cart.push(testInfo.title);
 * };
 * ```
 */
export type TestBody<F> = (fixtures: F, testInfo: TestInfo) => void | Promise<void>;

/**
 * A `beforeAll`/`afterAll` hook: worker fixtures and {@link WorkerInfo}.
 *
 * @example
 * ```ts
 * import type { WorkerHook } from '@prismtest/core';
 *
 * const log: WorkerHook<object> = (_, info) => console.log(`worker ${info.workerIndex}`);
 * ```
 */
export type WorkerHook<W> = (fixtures: W, workerInfo: WorkerInfo) => void | Promise<void>;

/**
 * A test fixture: set up, `await use(value)`, tear down.
 *
 * @example
 * ```ts
 * import type { TestFixture } from '@prismtest/core';
 *
 * const cart: TestFixture<string[], object> = async (_, use) => {
 *   const items: string[] = [];
 *   await use(items);
 *   items.length = 0;
 * };
 * ```
 */
export type TestFixture<R, Args> = (
  fixtures: Args,
  use: (value: R) => Promise<void>,
  testInfo: TestInfo,
) => void | Promise<void>;

/**
 * A worker fixture: set up once per worker, torn down when the worker stops.
 *
 * @example
 * ```ts
 * import type { WorkerFixture } from '@prismtest/core';
 *
 * const server: WorkerFixture<{ url: string }, object> = async (_, use, info) => {
 *   await use({ url: `http://localhost:${4000 + info.workerIndex}` });
 * };
 * ```
 */
export type WorkerFixture<R, Args> = (
  fixtures: Args,
  use: (value: R) => Promise<void>,
  workerInfo: WorkerInfo,
) => void | Promise<void>;

/**
 * Options of a fixture given as a `[fn, options]` pair.
 *
 * @example
 * ```ts
 * import type { FixtureOptions } from '@prismtest/core';
 *
 * const perWorker: FixtureOptions = { scope: 'worker', auto: true };
 * ```
 */
export interface FixtureOptions {
  /** `test` (default): per attempt. `worker`: once per worker process. */
  readonly scope?: 'test' | 'worker';
  /** Set up for every test (or, for a worker fixture, every worker), even when no one asks for it. */
  readonly auto?: boolean;
  /**
   * Setup time limit of a worker fixture, separate from the timeout of the
   * test or hook that first needs it. Default: the config's `timeoutMs`.
   */
  readonly timeoutMs?: number;
}

/**
 * The object `test.extend<T, W>()` takes: test fixtures of `T` as functions,
 * values, or `[fn, { scope?: 'test', auto? }]`; worker fixtures of `W` as
 * `[fn, { scope: 'worker', auto? }]`. Test fixtures can use `T`, `W` and the
 * parent's fixtures; worker fixtures only worker fixtures.
 *
 * @example
 * ```ts
 * import type { Fixtures } from '@prismtest/core';
 *
 * const fixtures: Fixtures<{ cart: string[] }, { port: number }, object, object> = {
 *   port: [async (_, use, info) => use(4000 + info.workerIndex), { scope: 'worker' }],
 *   cart: async ({ port }, use) => use([`http://localhost:${port}`]),
 * };
 * ```
 */
export type Fixtures<T extends object, W extends object, PT extends object, PW extends object> = {
  readonly [K in keyof T]:
    | TestFixture<T[K], T & W & PT & PW>
    | readonly [TestFixture<T[K], T & W & PT & PW>, FixtureOptions & { readonly scope?: 'test' }]
    | (T[K] extends (...args: never[]) => unknown ? never : T[K]);
} & {
  readonly [K in keyof W]:
    | readonly [WorkerFixture<W[K], W & PW>, FixtureOptions & { readonly scope: 'worker' }]
    | (W[K] extends (...args: never[]) => unknown ? never : W[K]);
};

/**
 * `test` plus its fixtures `T` (per test) and `W` (per worker). Returned by
 * {@link test}.extend().
 *
 * @example
 * ```ts
 * import { test, type TestType } from '@prismtest/core';
 *
 * export const it: TestType<{ cart: string[] }, object> = test.extend<{ cart: string[] }>({
 *   cart: async (_, use) => use([]),
 * });
 * ```
 */
export interface TestType<T extends object, W extends object> {
  /** Declares a test. */
  (title: string, body: TestBody<T & W>): void;
  /** Declares a test with settings such as `timeoutMs` or `retries`. */
  (title: string, details: TestDetails, body: TestBody<T & W>): void;
  /** Declares a focused test: in its file, only focused tests run. */
  only: TestDeclare<T & W>;
  /** Declares a test that is reported as skipped and does not run. */
  skip: TestDeclare<T & W>;
  /** Groups tests. Its details apply to the tests inside. */
  describe: Describe;
  /** Runs before each test in this file or describe; gets test fixtures. */
  beforeEach(fn: TestBody<T & W>): void;
  /** Runs after each test in this file or describe, also after a failure; gets test fixtures. */
  afterEach(fn: TestBody<T & W>): void;
  /** Runs once before the tests of this file or describe, in each worker that runs them. */
  beforeAll(fn: WorkerHook<W>): void;
  /** Runs once after the tests of this file or describe. */
  afterAll(fn: WorkerHook<W>): void;
  /** Returns a new `test` with more fixtures (runner.md §3). */
  extend<T2 extends object = object, W2 extends object = object>(
    fixtures: Fixtures<T2, W2, T, W>,
  ): TestType<T & T2, W & W2>;
}

/**
 * `test.only` and `test.skip`: same arguments as `test`.
 *
 * @example
 * ```ts
 * import { test } from '@prismtest/core';
 *
 * test.skip('waits for the new checkout', async () => {});
 * ```
 */
export interface TestDeclare<F> {
  (title: string, body: TestBody<F>): void;
  (title: string, details: TestDetails, body: TestBody<F>): void;
}

/**
 * `test.describe`, with `.only` and `.skip`.
 *
 * @example
 * ```ts
 * import { test } from '@prismtest/core';
 *
 * test.describe('checkout', { retries: 2 }, () => {
 *   test('pays', async () => {});
 * });
 * ```
 */
export interface Describe {
  (title: string, body: () => void): void;
  (title: string, details: TestDetails, body: () => void): void;
  only: DescribeDeclare;
  skip: DescribeDeclare;
}

/**
 * `test.describe.only` and `test.describe.skip`.
 *
 * @example
 * ```ts
 * import { test } from '@prismtest/core';
 *
 * test.describe.only('focused group', () => {
 *   test('runs', async () => {});
 * });
 * ```
 */
export interface DescribeDeclare {
  (title: string, body: () => void): void;
  (title: string, details: TestDetails, body: () => void): void;
}

function makeDescribe(): Describe {
  const declare =
    (mode: Mode) =>
    (title: string, second: TestDetails | (() => void), third?: () => void): void => {
      const what = mode === 'normal' ? 'test.describe' : `test.describe.${mode}`;
      const args = parseArgs(what, title, second, third);
      const collector = activeCollector(`${what}("${args.title}")`);
      const parent = collector.current;
      const suite = newSuite(args.title, parent, args.details, mode, callSite(collector));
      parent.entries.push(suite);
      collector.current = suite;
      try {
        const result = (args.fn as () => unknown)();
        if (result instanceof Promise) {
          result.catch(() => undefined);
          throw new PrismError({
            code: 'invalid-request',
            message: `${what}("${args.title}") got an async function. Describe bodies run synchronously while the file loads; declare tests in it without await, and do async work in hooks or fixtures.`,
          });
        }
      } finally {
        collector.current = parent;
      }
    };
  return Object.assign(declare('normal'), {
    only: declare('only'),
    skip: declare('skip'),
  }) as Describe;
}

function makeTest<T extends object, W extends object>(registry: FixtureRegistry): TestType<T, W> {
  const declare =
    (mode: Mode) =>
    (title: string, second: TestDetails | Fn, third?: Fn): void => {
      const what = mode === 'normal' ? 'test' : `test.${mode}`;
      const args = parseArgs(what, title, second, third);
      const collector = activeCollector(`${what}("${args.title}")`);
      const node: TestNode = {
        type: 'test',
        title: args.title,
        fn: args.fn as TestNode['fn'],
        details: args.details,
        mode,
        registry,
        requested: requestedFixtures(args.fn),
        location: callSite(collector),
        parent: collector.current,
        index: collector.tests.length,
      };
      collector.current.entries.push(node);
      collector.tests.push(node);
    };
  const hook = (kind: HookKind) => (fn: Fn) => {
    const collector = activeCollector(`test.${kind}()`);
    if (typeof fn !== 'function') {
      throw new PrismError({
        code: 'invalid-request',
        message: `test.${kind}() needs a function, but got ${typeof fn}. Write test.${kind}(async () => { … }).`,
      });
    }
    collector.current.hooks.push({
      kind,
      fn: fn as HookNode['fn'],
      registry,
      requested: requestedFixtures(fn),
      location: callSite(collector),
    });
  };
  return Object.assign(declare('normal'), {
    only: declare('only'),
    skip: declare('skip'),
    describe: makeDescribe(),
    beforeEach: hook('beforeEach'),
    afterEach: hook('afterEach'),
    beforeAll: hook('beforeAll'),
    afterAll: hook('afterAll'),
    extend: (fixtures: Readonly<Record<string, unknown>>) =>
      makeTest(defineFixtures(registry, fixtures)),
  }) as unknown as TestType<T, W>;
}

/**
 * Declares a test (RUN-1). The body gets the fixtures it destructures and a
 * {@link TestInfo}. Use `test.describe` to group tests, `test.beforeEach` and
 * friends for hooks, `test.only`/`test.skip` to focus or skip, and
 * `test.extend` to add fixtures. Run test files with {@link runTests}.
 *
 * Built-in fixture: `app`, a fresh browser page or app for each test that
 * destructures it, launched from the config's `use` section and closed
 * after the test (launch.md §4). Tests that do not ask for it start nothing.
 *
 * @example
 * ```ts
 * import { by, expect, test } from '@prismtest/core';
 *
 * test.describe('cart', () => {
 *   test.beforeEach(async (_, testInfo) => console.log(`starting ${testInfo.title}`));
 *
 *   test('adds an item', async ({ app }) => {
 *     await app.navigate('https://shop.example.com');
 *     await app.tap(by.role('button', { name: 'Add to cart' }));
 *     await expect(app.find(by.text('1 item'))).toBeVisible();
 *   });
 *
 *   test('survives a slow backend', { timeoutMs: 60_000, retries: 2 }, async (_, { signal }) => {
 *     // pass `signal` to act()/expect() so they stop when the test times out
 *   });
 * });
 * ```
 */
export const test: TestType<BuiltinFixtures, object> = makeTest(builtinFixtures());

/** The built-in fixtures, set up only when a test names them (never through `...rest`). */
function builtinFixtures(): FixtureRegistry {
  const defs = defineFixtures(new Map(), { app: appFixture });
  return new Map([...defs].map(([name, def]) => [name, { ...def, byNameOnly: true }]));
}
