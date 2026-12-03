# Design note: test runner v0 in `@prismtest/core`

| | |
| --- | --- |
| Task | P0-07 (first slice, proposed as P0-07a; see §9) |
| Requirements | RUN-1, RUN-3 |
| Status | Draft, for review |
| Code | `packages/core/src/runner/*.ts`, `packages/core/src/secrets.ts`, `packages/reporter-junit` |

## 1. Public API

```ts
// tests/cart.test.ts
import { test } from '@prismtest/core'; // `prismtest` re-exports it once that package exists

const it = test.extend<{ cart: string[] }, { server: { url: string } }>({
  server: [
    async (_, use) => {
      const server = { url: 'http://localhost:4000' }; // started once per worker
      await use(server);
      // stopped when the worker finishes
    },
    { scope: 'worker' },
  ],
  cart: async ({ server }, use) => {
    const cart: string[] = [server.url];
    await use(cart); // set up for each test that asks for it
    cart.length = 0; // teardown
  },
});

it.describe('cart', () => {
  it.beforeEach(async ({ cart }) => cart.push('setup'));

  it('adds an item', async ({ cart }, testInfo) => {
    cart.push('TSHIRT-M');
    testInfo.retry; // 0 on the first attempt
  });

  it('is slow', { timeoutMs: 60_000, retries: 2 }, async ({ cart }) => {
    /* ... */
  });

  it.skip('not yet', async () => {});
});
```

```ts
// run.ts: programmatic entry point. `prism test` (P0-08) will wrap it.
import { runTests } from '@prismtest/core';
import { junitReporter } from '@prismtest/reporter-junit';

const result = await runTests({
  testDir: 'tests',
  workers: 4,
  retries: 1,
  timeoutMs: 30_000,
  actionTimeoutMs: 15_000,
  reporters: [junitReporter({ outputFile: 'test-results/junit.xml' })],
  secrets: [process.env.API_TOKEN ?? ''],
});
process.exitCode = result.status === 'passed' ? 0 : 1;
```

| Export | Purpose |
| --- | --- |
| `test(title, fn)`, `test(title, details, fn)` | Declares a test. `fn(fixtures, testInfo)`. `details`: `timeoutMs`, `retries`, `actionTimeoutMs`, `expectTimeoutMs` |
| `test.only`, `test.skip` | Focus or skip one test |
| `test.describe(title, [details,] fn)`, `.only`, `.skip` | Groups tests; `details` are inherited by everything inside |
| `test.beforeEach`, `test.afterEach` | Per-test hooks; get test and worker fixtures and `testInfo` |
| `test.beforeAll`, `test.afterAll` | Per-describe hooks; get worker fixtures and `workerInfo` |
| `test.extend<T, W>(fixtures)` | New `test` with more fixtures (§3) |
| `runTests(config)` | Finds files, runs them in worker processes, calls reporters, resolves with a `RunResult` |
| `Reporter` and the result types | Reporter API (§6) |
| `formatTestError(error)` | Text rendering of a `SerializedError` shared by reporters (message, `Expected:`/`Received:`, stack) |
| `registerSecret(text)`, `maskSecrets(value)` | Process-wide secret masking (§7) |
| `findTestFiles(config)` | The file collection `runTests` uses, for tools that only list |

The hooks are methods of `test` (Playwright style) rather than global functions: a hook declared on an extended `test` is typed with its fixtures, and there is no clash with Vitest's or Jest's globals in the same repo.

**Not in the PRD sketch, so explained here:** the PRD shows `test('…', async ({ api, app }) => …)`. `api` and `app` are fixtures that `@prismtest/api` and P0-18 (`launch()`) will add with `test.extend`; the runner itself ships no built-in fixtures yet. Prism's `expect` for plain values (`expect(1).toBe(1)`) is a follow-up (§9).

## 2. Test tree and collection

A worker imports a test file while a *collector* is installed on `globalThis` (`Symbol.for('prismtest.runner.collector')`), so `test()` calls from any copy of `@prismtest/core` (ESM and CommonJS, or a duplicated install) land in the same tree. `test()` outside collection (a file imported directly, or `test()` inside a running test) throws `invalid-request` explaining how to run the file. `test.extend()` needs no collector, so shared fixture modules can create their `test` at import time.

Each test records its call site (file, line, column) from the stack, for reporters.

**`only` is per file** (the Jest and Vitest rule, not Playwright's global rule): if a file has `test.only` or `describe.only`, only the focused tests of that file run and the rest of that file is reported as skipped; other files run in full. Global focus would need every file collected before any runs. `forbidOnly: true` (meant for CI) turns any `only` into a run error, so the run fails.

## 3. Fixtures

`test.extend<T, W>(definitions)` adds test-scoped fixtures `T` and worker-scoped fixtures `W`:

```ts
name: async (fixtures, use, testInfo) => { setup; await use(value); teardown }            // test scope
name: [async (fixtures, use, workerInfo) => { … }, { scope: 'worker', auto?: boolean }]  // worker scope
name: 'a plain value'                                                                       // constant
```

- **Which fixtures are set up.** The names destructured in the first parameter of the test body, of the `beforeEach`/`afterEach` hooks around it and of each fixture function (Playwright's rule), plus fixtures marked `auto: true`. A rest element (`{ a, ...rest }`) asks for all of them. A first parameter that is not destructured (`(fx) => fx.app`) asks for none, and reading an unprepared fixture from it throws an error that says to destructure it. Names are parsed from `fn.toString()`; a transpiler that rewrites destructuring would hide them, but tsc (target ES2023), Node's type stripping, esbuild and swc keep it.
- **Scopes.** Test fixtures are set up per attempt, lazily, in dependency order, and torn down in reverse order after `afterEach`. Worker fixtures are set up on first use and kept for the life of the worker process (across files), torn down when the worker stops, in reverse order. A worker fixture or a `beforeAll`/`afterAll` hook that asks for a test fixture fails with `invalid-request`. Cycles fail with the chain (`a -> b -> a`).
- **Identity.** A fixture instance belongs to its function and name. Files that extend `test` with the same shared definitions (or import one extended `test`) share worker fixtures; two different functions under the same name get separate instances.
- **Overrides.** A later `extend` that redefines a name replaces it. v0 does not let the override use the parent's value (Playwright's `async ({ page }, use)` inside a `page` override); that is a follow-up.
- **Contract.** A fixture must call `use` exactly once. Returning without calling it fails the test with "fixture X returned without calling use()". An error thrown after `use` (in teardown) fails a test that had passed; for worker fixtures it is a run error.

## 4. Execution, timeouts and retries

Inside one worker, tests of a file run one at a time in declaration order. For each describe: `beforeAll` hooks, then its tests and nested describes in order, then `afterAll` hooks. A describe whose tests are all skipped runs no hooks.

**One attempt** has two phases, each with the test's `timeoutMs` (default 30 s; `0` means no limit):

1. `beforeEach` hooks (outer to inner), the fixtures each needs, then the body.
2. `afterEach` hooks (inner to outer, run even when phase 1 failed), then test-fixture teardown.

On a timeout the attempt fails with status `timedOut`, `testInfo.signal` is aborted (pass it to `act`/`expect`, which then stop with `cancelled`), and phase 2 still runs. JavaScript cannot stop the abandoned body; it keeps running in the background of that worker. Restarting the worker after a timeout is a follow-up (§9).

**Retries.** `retries` comes from the config (default 0), overridden by `describe` and then `test` details. A failed or timed-out attempt is run again, up to `retries` more times, in the same worker, with `beforeEach`/`afterEach` and fresh test fixtures; `beforeAll` hooks and worker fixtures are not run again. Outcomes: `passed` (first attempt passed), `flaky` (failed, then a retry passed), `failed` (every attempt failed), `skipped`. A flaky test does not fail the run, but every reporter shows it.

**Hook failures.** A failing `beforeAll` fails every test of its describe with that error (one attempt, no retries) and the describe's `afterAll` hooks still run. A failing `afterAll` is a run error.

**Errors outside a test.** An unhandled rejection or uncaught exception while a test runs fails that test; at other times it is a run error. A file that fails to import is a run error for that file.

**Auto-wait defaults.** Each worker is its own process, so `setAutoWaitDefaults` (process-global) is safe to use there: at start-up the worker applies `config.actionTimeoutMs` and `expectTimeoutMs`, and around each attempt it applies the test's `actionTimeoutMs`/`expectTimeoutMs` details and restores the previous values afterwards. Tests in one worker never overlap, so nothing leaks between them. Only the copy of `@prismtest/core` the worker loads is changed (a duplicated install would not see it).

## 5. Workers, distribution and sharding

`runTests` collects files (§5.1), applies the shard, then starts `min(workers, files)` child processes with `child_process.fork` and IPC (`serialization: 'advanced'`). Default `workers`: half of `os.availableParallelism()`, at least 1. `workers: 1` is the serial mode: the same code path, one process.

Child processes rather than `worker_threads`: a crashing test, `process.exit()` or a native driver addon cannot take the runner down; `setAutoWaitDefaults` and other process-wide state are naturally isolated; and stdout/stderr can be attributed per test.

**Distribution is per file and dynamic**: an idle worker gets the next file in the queue (sorted by path), so a slow file does not hold back a fixed batch. The worker first sends the file's test list, then one `testBegin`/`testEnd` pair per attempt, captured output and errors, then `fileDone`. When the queue is empty the host sends `stop`, the worker tears down worker fixtures and exits.

**A worker that dies** (crash, `process.exit()`, out of memory) fails the running test with "the worker process exited unexpectedly (exit code …)" plus the end of its stderr, marks the file's remaining tests as failed ("not run: the worker running this file exited"), and the host starts a replacement for the rest of the queue. Those tests are not retried in v0.

**A worker that stops answering.** Both phases of an attempt have time limits inside the worker, so an attempt that has not ended after twice the test's `timeoutMs` plus 5 s means the worker's event loop is blocked (a synchronous endless loop). The host kills it and reports it like a crash, with a message that says so. Tests with `timeoutMs: 0` have no watchdog.

**Sharding** (`shard: { current, total }`, 1-based) is per file: after sorting, file `i` belongs to shard `i % total + 1`. It is file-level, so shards are only as balanced as the files.

**Host/worker messages** are internal to one package version and travel over Node's IPC channel; they are not part of the host/agent protocol (protocol.md), so they carry no version.

### 5.1 Collection

`testDir` (default `process.cwd()`) is walked recursively, skipping `node_modules` and dot-directories. Relative paths (with `/`) are matched against `testMatch` (default `**/*.{test,spec}.{ts,mts,cts,js,mjs,cjs}`) and must not match `testIgnore`. Globs support `**`, `*`, `?` and `{a,b}`; Node's own `fs.glob` and `path.matchesGlob` are still experimental on Node 22.12. No files is a run error naming the directory and patterns.

**TypeScript test files** load with Node's type stripping: on Node versions where it is not on by default (22.12 to 22.17), the runner adds `--experimental-strip-types` to the workers. The worker also registers a small resolve hook: when a relative `./x.js` import from a `.ts` file does not exist, it tries `./x.ts`, as `tsc`'s NodeNext style expects. Type stripping cannot handle `enum`, `namespace` or parameter properties in test files, and does not read `tsconfig` `paths`; a full loader is P0-08's concern. `execArgv` passes extra Node flags to the workers.

## 6. Reporter API

```ts
interface Reporter {
  onBegin?(info: RunBeginInfo): void | Promise<void>;
  onTestBegin?(test: TestCaseInfo, attempt: number): void | Promise<void>;
  onTestEnd?(test: TestCaseInfo, attempt: TestAttemptResult): void | Promise<void>;
  onOutput?(output: TestOutput): void | Promise<void>;
  onError?(error: RunError): void | Promise<void>;
  onEnd?(result: RunResult): void | Promise<void>;
}
```

Reporters are objects passed in `config.reporters`, called on the host in order, and awaited. `onTestEnd` is called once per attempt; skipped tests get only `onTestEnd` (status `skipped`), no `onTestBegin`. `onEnd` gets the whole result tree (each test with all its attempts, outcome, output; run errors; stats), which is all a file reporter such as JUnit needs. An exception in a reporter is caught, added to `result.errors` and makes the run fail; the other reporters still run. Loading reporters by module name from a config file is P0-08.

Errors cross the process boundary as `SerializedError`: `name`, `message`, `stack`, and for `PrismError`s `code`, `retryable` and `details`. For assertion errors (`PrismAssertionError` with code `assertion-failed`, or Node's `AssertionError`), `matcher`, `negated`, and `expected`/`actual` rendered with `util.inspect` (depth 4, one line). `formatTestError()` turns one into text with `Expected:` and `Received:` lines.

### 6.1 JUnit reporter (`@prismtest/reporter-junit`)

`junitReporter({ outputFile = 'test-results/junit.xml', suiteName = 'Prism' })` writes one file in `onEnd`: one `<testsuite>` per file, one `<testcase>` per test (`name` is the title path joined with ` › `, `classname` the file, `file` and `line` from the call site, `time` in seconds). Assertion failures are `<failure>`, other errors `<error>` (Surefire's convention), skipped tests `<skipped/>`. Retries follow Surefire's rerun format, which Jenkins, GitLab and most CI parsers read: failed earlier attempts of a flaky test are `<flakyFailure>`/`<flakyError>`, earlier attempts of a test that failed every time are `<rerunFailure>`/`<rerunError>`. Captured output goes into `<system-out>`/`<system-err>`. Run errors become a `<testcase>` named `[run error]` with an `<error>`. Text is XML-escaped, characters XML 1.0 forbids are dropped and ANSI colour codes are stripped.

**Package placement.** Reporters live in `packages/reporter-*` as CLAUDE.md lays out. The reporter types and `formatTestError` stay in core, because every reporter (and plugins, RUN-6) needs them.

## 7. Secrets

`registerSecret(text)` adds `text` to a process-wide set; `maskSecrets(value)` replaces every occurrence of each registered secret by `***` inside the strings of a value (arrays and plain objects walked; keys untouched). `act()` registers the text of every `type` action with `secret: true` and of every `type` into a password field. In a worker, every message to the host (titles, errors with their stacks and details, captured output) is masked first, so secret text typed during a test never reaches a reporter. `config.secrets` (for example tokens from the environment) is registered in every worker and also masked on the host. Empty strings are ignored. Masking is plain substring replacement, like auto-wait's (auto-wait.md §2.3): a very short secret such as a one-digit PIN also masks unrelated text in later reports of that worker, which errs on the safe side.

## 8. Error messages

Configuration errors are `invalid-request` and say what was wrong and how to fix it, for example: `runTests() option "workers" must be a whole number >= 1, but got 0. Use workers: 1 to run files one after another.`, `No test files found in /repo/tests matching **/*.{test,spec}.{ts,…} (ignoring **/node_modules/**). Check testDir and testMatch.`, `Fixture "db" is a test fixture, but worker fixture "server" asks for it. Worker fixtures can only use other worker fixtures; make "db" a worker fixture or "server" a test fixture.`

## 9. Split and follow-ups

This PR is the first slice. Proposed sub-tasks:

| ID | Scope | Acceptance |
| --- | --- | --- |
| **P0-07a** (this PR) | `test`/`describe`/hooks/fixtures/retries/timeouts, worker processes, file sharding, reporter API, JUnit reporter, secret masking, auto-wait mapping | Vitest tests for each behaviour, including a real multi-worker run that produces JUnit XML with expected/actual and no secret text |
| **P0-07b** | `@prismtest/reporter-html`: one static, self-contained HTML file (inline CSS/JS, no external assets) with a summary, filters by outcome, per-test attempts, errors with `Expected:`/`Received:`, output; masked like JUnit | Unit tests on the generated HTML (escaping, expected/actual, flaky attempts, no secret text); an end-to-end run through `runTests` |

Later follow-ups, not P0-07: one `expect` for values and locators (auto-wait.md §5); a console (list) reporter and loading reporters by name (P0-08 with the CLI and config file); restarting a worker after a timeout or failure for isolation; retrying tests a crashed worker did not run; global `only`; test-level sharding; fixture overrides that use the parent's value; `testInfo.attach()` for screenshots and traces (CORE-9, RUN-3 trace viewer); per-test reporting of skipped or shortened waits (principle 5).
