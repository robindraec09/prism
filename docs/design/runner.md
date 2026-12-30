# Design note: test runner v0 in `@prismtest/core`

| | |
| --- | --- |
| Task | P0-07 (first slice, proposed as P0-07a; see §9); P1-03 projects (§5.3) |
| Requirements | RUN-1, RUN-3, CORE-1 (projects) |
| Status | Draft, for review |
| Code | `packages/core/src/runner/*.ts`, `packages/core/src/secrets.ts`, `packages/reporter-junit`, `packages/reporter-html` |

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

**Not in the PRD sketch, so explained here:** the PRD shows `test('…', async ({ api, app }) => …)`. `app` is built into the default `test` since P0-18 (launch.md §4); `api` is a fixture that `@prismtest/api` will add. Prism's `expect` for plain values (`expect(1).toBe(1)`) is a follow-up (§9).

## 2. Test tree and collection

A worker imports a test file while a *collector* is installed on `globalThis` (`Symbol.for('prismtest.runner.collector')`), so `test()` calls from any copy of `@prismtest/core` (ESM and CommonJS, or a duplicated install) land in the same tree. `test()` outside collection (a file imported directly, or `test()` inside a running test) throws `invalid-request` explaining how to run the file. `test.extend()` needs no collector, so shared fixture modules can create their `test` at import time.

Each test records its call site (file, line, column) from the stack, for reporters.

**`only` is per file** (the Jest and Vitest rule, not Playwright's global rule): if a file has `test.only` or `describe.only`, only the focused tests of that file run and the rest of that file is reported as skipped; other files run in full. Global focus would need every file collected before any runs. `forbidOnly: true` turns any `only` into a run error, so the run fails. It defaults to `true` when the `CI` environment variable is set (and is not `0` or `false`), so a forgotten `.only` cannot make CI green by skipping tests; pass `forbidOnly: false` to allow it.

## 3. Fixtures

`test.extend<T, W>(definitions)` adds test-scoped fixtures `T` and worker-scoped fixtures `W`:

```ts
name: async (fixtures, use, testInfo) => { setup; await use(value); teardown }            // test scope
name: [async (fixtures, use, workerInfo) => { … }, { scope: 'worker', auto?, timeoutMs? }]  // worker scope
name: 'a plain value'                                                                       // constant
```

- **Which fixtures are set up.** The names destructured in the first parameter of the test body, of the `beforeEach`/`afterEach` hooks around it and of each fixture function (Playwright's rule), plus fixtures marked `auto: true`. A rest element (`{ a, ...rest }`) asks for every *test* fixture except built-in ones such as `app` (P0-18), which start a browser or device and are set up only when named; worker fixtures (a browser, a server) are only set up when asked for by name, so a rest element never starts them by accident. A first parameter that is not destructured (`(fx) => fx.app`) asks for none, and reading an unprepared fixture from it throws an error that says to destructure it. Names are parsed from `fn.toString()`; a transpiler that rewrites destructuring would hide them, but tsc (target ES2023), Node's type stripping, esbuild and swc keep it.
- **Scopes.** Test fixtures are set up per attempt, lazily, in dependency order, and torn down in reverse order after `afterEach`. Worker fixtures are set up on first use and kept for the life of the worker process (across files), torn down when the worker stops, in reverse order. A worker fixture's setup runs in its own step before the attempt or hook that needs it, limited by its own `timeoutMs` (default: the config's `timeoutMs`), so a slow browser start does not eat the first test's time. A setup that fails is not cached: the next user tries again. A worker fixture or a `beforeAll`/`afterAll` hook that asks for a test fixture fails with `invalid-request`. Cycles fail with the chain (`a -> b -> a`).
- **Identity.** A fixture instance belongs to its function and name **and the values of the fixtures it uses**. Files that extend `test` with the same shared definitions (or import one extended `test`) share worker fixtures, but a `browser` fixture that uses `browserName: 'chromium'` is a different instance from the same `browser` with `browserName: 'firefox'`. Two different functions under one name get separate instances. These value-based identities live in the worker's fixture pool and are dropped with it, so the values they hold are never kept alive longer than the worker fixtures themselves; test fixtures live for one attempt and are simply keyed by their definition.
- **Overrides.** A later `extend` that redefines a name replaces it. v0 does not let the override use the parent's value (Playwright's `async ({ page }, use)` inside a `page` override); that is a follow-up.
- **Contract.** A fixture must call `use` exactly once. Returning without calling it fails the test with "fixture X returned without calling use()". An error thrown after `use` (in teardown) fails a test that had passed; for worker fixtures it is a run error. A fixture whose setup outlives its test (the test timed out first) is released as soon as it calls `use`, so its teardown code still runs and frees what it made.

## 4. Execution, timeouts and retries

Inside one worker, tests of a file run one at a time in declaration order. For each describe: `beforeAll` hooks, then its tests and nested describes in order, then `afterAll` hooks. A describe whose tests are all skipped runs no hooks.

**One attempt** has a worker-fixture step and three phases. Each phase has the test's `timeoutMs` (default 30 s; `0` means no limit):

0. Worker fixtures the attempt needs, each limited by its own `timeoutMs` (§3).
1. `beforeEach` hooks (outer to inner), the test fixtures each needs, then the body.
2. `afterEach` hooks (inner to outer, run even when phase 1 failed).
3. Test-fixture teardown.

On a timeout the attempt fails with status `timedOut`, `testInfo.signal` is aborted (pass it to `act`/`expect`, which then stop with `cancelled`), and phases 2 and 3 still run. JavaScript cannot stop the abandoned body, so the worker is then replaced (below) and the body dies with its process instead of bleeding into later tests.

**Retries run in a fresh worker (Playwright's model).** `retries` comes from the config (default 0), overridden by `describe` and then `test` details. A worker runs each test once, as the attempt the host asks for. After an attempt that timed out, or failed with retries left, the worker stops running that file (its `afterAll` hooks still run), reports `fileDone` with `retire: true`, tears down worker fixtures and exits. The host queues the rest of the file ahead of other files: the failed test as its next attempt, then the tests that did not run yet, and a new worker picks it up. So every retry starts with fresh module state, fresh worker fixtures and `beforeAll` hooks run again; a test that needs to know it is a retry reads `testInfo.retry`. A test that fails with no retries left does not replace the worker. Outcomes: `passed` (first attempt passed), `flaky` (failed, then a retry passed), `failed` (every attempt failed), `skipped`. A flaky test does not fail the run, but every reporter shows it.

**Hook failures.** A failing (or timed-out) `beforeAll` fails every test of its describe with that error and the describe's `afterAll` hooks still run; the tests are then retried like any failed test, `beforeAll` included. A failing `afterAll` is a run error.

**Errors outside a test.** An unhandled rejection or uncaught exception while a test runs fails that test. One that arrives when no test runs is a run error that names the last test that ran ("after test X ended (it may have left work running)"). A file that fails to import, or does not finish importing within `timeoutMs` (a top-level `await` that never settles), is a run error for that file; after an import timeout the worker is replaced.

**Auto-wait defaults.** Each worker is its own process, so `setAutoWaitDefaults` (process-global) is safe to use there: at start-up the worker applies `config.actionTimeoutMs` and `expectTimeoutMs`, and around each attempt it applies the test's `actionTimeoutMs`/`expectTimeoutMs` details and restores the previous values afterwards. Tests in one worker never overlap, so nothing leaks between them. Only the copy of `@prismtest/core` the worker loads is changed (a duplicated install would not see it).

## 5. Workers, distribution and sharding

`runTests` collects files (§5.1), applies the shard, then starts `min(workers, files)` child processes with `child_process.fork` and IPC (`serialization: 'advanced'`). Default `workers`: half of `os.availableParallelism()`, at least 1. `workers: 1` is the serial mode: the same code path, one process.

Child processes rather than `worker_threads`: a crashing test, `process.exit()` or a native driver addon cannot take the runner down; `setAutoWaitDefaults` and other process-wide state are naturally isolated; and stdout/stderr can be attributed per test.

**Worker flags.** Workers start with the host's own `process.execArgv` (so `--import`, `--require`, `--conditions`, loaders and memory limits carry over) minus inspector flags (`--inspect*`, `--debug*`: every worker would fight for the port) and flags that only describe how the host was started (`-e`/`--eval`, `-p`/`--print`, `-i`, `-c`, `--input-type`, `--test*`, `--watch*`, `--run`: with them a worker would run the host's script, a REPL or a watcher instead of its entry point), then `config.execArgv`. On Node versions that do not strip TypeScript types by default (22.12 to 22.17, 23.0 to 23.5), `--experimental-strip-types` is added unless the host already set `--experimental-strip-types`, `--no-experimental-strip-types` or `--experimental-transform-types`; `process.features.typescript` alone cannot tell these cases apart. The runner does not hide `ExperimentalWarning`s: on those Node versions the type-stripping warning appears in the workers' stderr output.

**Distribution is per file and dynamic**: an idle worker gets the next job in the queue (files sorted by path; resumed files go first), so a slow file does not hold back a fixed batch. The worker first sends the file's test list, then one `testBegin`/`testEnd` pair per test, captured output and errors, then `fileDone`. When the queue is empty the host sends `stop`, the worker tears down worker fixtures and exits. Replacements are started whenever there is work and fewer than `workers` processes are running.

**A worker that dies** (crash, `process.exit()`, out of memory, killed by the watchdog) fails the running test with "the worker process exited unexpectedly (exit code …)" plus the end of its stderr. The rest of the file is resumed in a replacement worker exactly like a retry: the crashed test as its next attempt if it has retries left, then the tests that did not run yet; skipped tests stay skipped. If the dead worker recorded no attempt at all for its job (it died in a `beforeAll` hook, a worker fixture or while loading), the remaining tests are failed as "not run" instead, so a file that kills every worker cannot loop forever. A worker that dies before it is ready (bad `execArgv`) is not replaced; the files left are failed with a run error.

**A worker that stops answering.** Every worker sends a heartbeat over IPC (every `workerWatchdogMs / 4`, at most 1 s). A worker that sends nothing for `workerWatchdogMs` (default twice `timeoutMs` plus 5 s; `0`, or `timeoutMs: 0`, turns it off) has a blocked event loop, for example a synchronous endless loop in a test, a hook, a worker fixture, the top level of a test file or worker teardown. The host kills it and handles it like a crash, with a message that says so. Everything that can hang *asynchronously* has its own time limit inside the worker, so the heartbeat only has to catch blocked loops. A worker that has not sent `ready` yet is still loading Node, the resolve hook and core (seconds on a slow CI machine, before any heartbeat can be sent), so until then the bound is `max(workerWatchdogMs, 60 s)`; this keeps a short `workerWatchdogMs` from killing workers that are merely starting.

**Process cleanup.** Nothing a test starts (a browser, `adb`, an emulator, a server) may outlive its worker, and no worker may outlive the run:

- **Process groups (POSIX).** Workers are started `detached`, so each leads its own process group and everything a test starts joins it unless it asks for its own session. The watchdog and the exit grace kill the whole group, and as soon as a worker exits the host kills what is left in its group.
- **Tracked children (all platforms).** The worker wraps `ChildProcess.prototype.spawn` (the path of `spawn`, `exec`, `execFile` and `fork`) to know every process it started directly, and kills them in its `exit` handler. On Windows it uses `taskkill /T /F` on each of them, so their trees go too; this must happen in the worker, because `taskkill /T` on a parent that has already exited finds nothing. The host itself uses `taskkill /T /F` on a live worker's tree (watchdog, exit grace).
- **stdio held open.** The host waits for a worker's `close` event, which only comes when its stdout and stderr are closed, and a process that inherited them (`stdio: 'inherit'`) keeps them open. So on the worker's `exit` event the host first kills its process group, then waits at most 2 s for `close`; after that it destroys the stdout/stderr pipes and treats the worker as closed. A process that escaped every cleanup (its own session) therefore cannot hang the run.
- **The host dies or is killed.** What is guaranteed depends on the platform:
  - *POSIX:* the worker outlives the host, its IPC channel closes and its `disconnect` handler runs: it tears down the running test's fixtures and the worker fixtures (at most 2 s), kills its tracked children and its own process group (itself included).
  - *Windows:* a host that dies without running code (Task Manager, `TerminateProcess`, and `child.kill()` with *any* signal, which is `TerminateProcess` on Windows) takes the workers with it. libuv puts every non-detached child in a job object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`; when the host's handle closes, the OS kills the worker and everything in its job at once. Nothing a test started survives, but fixture teardown cannot run. Workers are deliberately not started `detached` on Windows: they would then survive the host (and could tear down), but they would lose this OS-level guarantee and every console program a test starts would open its own console window. Graceful paths still tear down on Windows: Ctrl+C in the console, `config.signal`, and a host that exits normally. Workers ignore SIGINT themselves (a Windows console sends Ctrl+C to every attached process), so the host's cancellation, not Node's default handler, decides how they stop.
- **SIGINT, SIGTERM and `config.signal`.** While a run is in progress, `runTests` listens for SIGINT and SIGTERM. The first one, or aborting `config.signal`, cancels the run: nothing new starts, every worker is disconnected (so it tears down and cleans up as above), the host kills what is still alive after 3 s, the running tests fail with code `cancelled`, the rest are reported as not run, and the result carries a `cancelled` run error. Reporters still get `onEnd`, so the JUnit file is written. After a signal, `runTests` then raises the same signal again with its handlers removed, so the process ends the way it would have without the runner. A second SIGINT/SIGTERM kills the workers at once and raises the signal immediately.

**Sharding** (`shard: { current, total }`, 1-based) is per file: after sorting, file `i` belongs to shard `i % total + 1`. It is file-level, so shards are only as balanced as the files.

**Host/worker messages** are internal to one package version and travel over Node's IPC channel; they are not part of the host/agent protocol (protocol.md), so they carry no version.

### 5.1 Collection

`testDir` (default `process.cwd()`) is walked by hand and pruned before reading: `node_modules`, dot-directories (`.git`, …) and directories that `testIgnore` covers (`skip/**` matches `skip/`) are never entered, and subdirectories that cannot be read (`EACCES`, `EPERM`) are skipped. Relative paths (with `/`) are matched against `testMatch` (default `**/*.{test,spec}.{ts,mts,cts,js,mjs,cjs}`) and must not match `testIgnore`. Files are sorted by that `/`-separated relative path, so the order, and with it shard assignment, is the same on Windows, macOS and Linux. Globs support `**`, `*`, `?` and `{a,b}`; Node's own `fs.glob` and `path.matchesGlob` are still experimental on Node 22.12. No files is a run error naming the directory and patterns.

**TypeScript test files** load with Node's type stripping: on Node versions where it is not on by default (22.12 to 22.17), the runner adds `--experimental-strip-types` to the workers (see "Worker flags" above). The worker also registers a small resolve hook (with the synchronous `module.registerHooks()` where Node has it, 22.15+ and 23.5+, else `module.register()`): when a relative `./x.js` import from a `.ts` file does not exist, it tries `./x.ts`, as `tsc`'s NodeNext style expects. Type stripping cannot handle `enum`, `namespace` or parameter properties in test files, and does not read `tsconfig` `paths`. The same rule binds core itself, whose sources the workers load directly in the repository's own tests: `packages/core/tsconfig.json` sets `erasableSyntaxOnly` (TypeScript 5.8+), so `tsc` rejects any construct type stripping cannot erase; a full loader is P0-08's concern. `execArgv` passes extra Node flags to the workers. **Migration note:** newer Node versions deprecate `module.register()` (DEP0205), so P0-08 already uses `registerHooks()` where it exists; once the `engines` floor reaches 22.15, the `module.register()` fallback can go.

### 5.2 Filters (P0-08)

`fileFilters` and `grep` select what runs; `prism test [filters...] --grep <regex>` maps to them (cli.md §4).

- **`fileFilters`** keeps the collected files whose absolute path, with `/` separators, contains one of the strings (a `\` in a filter is read as `/`). It applies after `testMatch`/`testIgnore` and before sharding, so shards split the filtered files. No file left is a run error naming the filters.
- **`grep`** (a `RegExp`, or a string compiled with `new RegExp`; `g` and `y` are dropped) is checked by the host and sent to the workers in their start-up settings. After collecting a file, a worker keeps only the tests whose describe titles and title, joined with spaces, match; the others are not run, not sent in `fileCollected` and not reported, and a describe without a kept test runs no hooks. With grep, `only` focuses among the kept tests: a `test.only` that grep left out does not skip the kept tests of its file (`forbidOnly` still sees every `only` in the file). No test kept in the whole run is a run error, so a mistyped pattern cannot pass CI with zero tests. With `shard` set the check is skipped: shards split files, not matches, so one shard of a filtered run can legitimately hold none (`--shard 3/4 --grep @smoke`); each shard then passes with zero tests.

### 5.3 Projects (P1-03)

One suite, several browsers or devices: `projects` runs the test files once per project, each with its own launch defaults.

```ts
// prism.config.ts
export default defineConfig({
  testDir: 'tests',
  use: { baseUrl: 'http://localhost:3000', headless: true },
  projects: [
    { name: 'chromium', use: { platform: 'web' } },
    { name: 'pixel', use: { platform: 'android', device: 'emulator-5554' } },
    { name: 'api', testMatch: 'api/**/*.test.ts' },
  ],
});
```

```
prism test                                  # every project
prism test --project chromium -p pixel      # these two (RunConfig.projectFilter)
```

| `Project` field | Meaning |
| --- | --- |
| `name` | Required, non-empty, unique. Shown in every report and selected with `--project` |
| `use` | Laid over `RunConfig.use` key by key (a shallow merge: a key given here replaces the top-level value as a whole, so a project's `api` or `app` replaces the top-level one). Optional: a project may differ only by `testMatch` |
| `testMatch` | Globs relative to `testDir` for this project; default `RunConfig.testMatch`. `testDir` and `testIgnore` are the run's |

The roadmap row names `{ name, use, testMatch? }`; `use` is optional here because a project that only selects files (`api` above) needs none.

- **Checks before any worker starts.** `projects` must be a non-empty array; names non-empty and unique; unknown keys fail with the closest one (`testmatch` → `testMatch`). Each project's `use` is checked as plain data, then **merged with the top-level `use` and checked against its platform's driver options schema** (P0-28, launch.md §9.4), with the label `projects["<name>"].use`, so a typo in one project's options stops the run with a "did you mean" naming that project. Only selected projects are checked. The top-level `use` is still checked on its own as before.
- **`projectFilter`** (`--project`, repeatable) names the projects to run; projects run in config order whatever the order given. An unknown name fails with `invalid-request`: `Unknown project "chromuim". Did you mean "chromium"? Projects: chromium, firefox.` (the CLI checks first and exits 2 with its own wording, cli.md §2). `projectFilter` without `projects` fails the same way.
- **Jobs.** Each project collects its files (`testMatch`, then `fileFilters`); the jobs are the (project, file) pairs, project by project in config order, files sorted as in §5.1. Sharding splits these pairs (`i % total`), so a shard can hold a file for one project and not another. `RunResult.files` lists each file once.
- **Workers run one project.** A worker gets its project's merged `use` and name in its start-up settings, applies the `use` with `setLaunchDefaults`, and only ever runs jobs of that project. So worker fixtures (a browser, a device) are never shared across projects, and `getLaunchDefaults()` in a test is always its project's. When a worker has no job of its project left, it stops and a worker for another project starts. `workers` bounds the processes across all projects; each spawned worker is for the project of the first queued job that the project's starting workers will not pick up.
- **Identity.** `TestCaseInfo.project` and `RunError.project` name the project; `testInfo.project` and `workerInfo.project` give it to tests and fixtures. Test IDs get `@<project>` (`cart.test.ts#0@firefox`), so the same test in two projects is two tests. `RunBeginInfo.projects` and `RunResult.projects` list the projects that ran. Without `projects` none of these fields is set and IDs are unchanged.
- **Empty projects.** A project whose `testMatch` finds no file is a run error naming it (`Project "typo" has no test files: …`), and the other projects still run. No file in any selected project is the usual "No test files found" error, listing each project's patterns.
- **Reports.** The `list` reporter prefixes tests and run errors with `[<project>]` and names the projects in its first line. JUnit (§6.1) and HTML (§6.2) carry the project too.

Not in this slice: per-project `retries`, `timeoutMs`, `testDir` or `testIgnore`; dependencies between projects (setup projects); a project-level `workers` limit.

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

Reporters are objects passed in `config.reporters`, called on the host in order, and awaited. `onTestEnd` is called once per attempt; skipped tests get only `onTestEnd` (status `skipped`), no `onTestBegin`. `onEnd` gets the whole result tree (each test with all its attempts, outcome, output; run errors; stats), which is all a file reporter such as JUnit needs. An exception in a reporter is caught, added to `result.errors` and makes the run fail; the other reporters still run. The CLI loads reporters by name from the config file or `--reporter`, and has a console `list` reporter (cli.md §5).

Errors cross the process boundary as `SerializedError`: `name`, `message`, `stack`, and for `PrismError`s `code`, `retryable` and `details`. For assertion errors (`PrismAssertionError` with code `assertion-failed`, or Node's `AssertionError`), `matcher`, `negated`, and `expected`/`actual` rendered with `util.inspect` (depth 4, one line). `formatTestError()` turns one into text with `Expected:` and `Received:` lines.

### 6.1 JUnit reporter (`@prismtest/reporter-junit`)

`junitReporter({ outputFile = 'test-results/junit.xml', suiteName = 'Prism' })` writes one file in `onEnd`: one `<testsuite>` per file, one `<testcase>` per test (`name` is the title path joined with ` › `, `classname` the file, `file` and `line` from the call site, `time` in seconds). Assertion failures are `<failure>`, other errors `<error>` (Surefire's convention), skipped tests `<skipped/>`. Retries follow Surefire's rerun format, which Jenkins, GitLab and most CI parsers read: a test that failed every attempt has its **first** run in `<failure>`/`<error>` (and counted from that run) and later runs in `<rerunFailure>`/`<rerunError>`; the failed runs of a flaky test are `<flakyFailure>`/`<flakyError>`. A failed test without any recorded attempt still gets an `<error>`, so counts and elements always agree. The `hostname` attribute is opt-in (`hostname: true` or a name), so shared reports do not reveal machine names. Captured output goes into `<system-out>`/`<system-err>`. Run errors become a `<testcase>` named `[run error]` with an `<error>`. **With projects** (§5.3) each `<testsuite>` is one project's file, named `<project> › <file>` (`firefox › tests/cart.test.ts`), and the test cases' and run errors' `classname` is the same, so CI servers show the same test in two projects as two tests; `file` stays the plain path. Text is XML-escaped, characters XML 1.0 forbids are dropped and ANSI CSI sequences (parameters 0x20-0x3F, final byte 0x40-0x7E) are stripped.

**Package placement.** Reporters live in `packages/reporter-*` as CLAUDE.md lays out. The reporter types and `formatTestError` stay in core, because every reporter (and plugins, RUN-6) needs them.

### 6.2 HTML reporter (`@prismtest/reporter-html`, P0-07b)

```ts
import { runTests } from '@prismtest/core';
import { htmlReporter, toHtml } from '@prismtest/reporter-html';

await runTests({
  testDir: 'tests',
  reporters: [htmlReporter({ outputFile: 'test-results/report.html', title: 'Checkout e2e' })],
});
const html: string = toHtml(result, { title: 'Checkout e2e' }); // the same document, for tools and tests
```

`htmlReporter({ outputFile = 'test-results/report.html', title = 'Prism test report', open = false })` writes one file in `onEnd`. `open: true` (open the report in a browser after the run) is a follow-up and is refused with `invalid-request` for now, so nobody relies on a no-op.

**One static file.** Inline CSS and one small inline script; no fonts, images, links or requests, so the file works offline, from `file://`, as a CI artifact and as an e-mail attachment. Contents, top to bottom: title, run outcome, start time (UTC), duration, workers and shard; the counts (total, passed, flaky, failed, skipped); run errors; outcome filters; then one section per file, one collapsible `<details>` per test (failed tests open) with its outcome, title path, duration, attempt count, call site (`file:line:column` relative to `testDir`), retries and timeout, and per attempt its status, duration, worker, errors (`formatTestError`, so `Expected:`/`Received:` lines; the whole expected and received values are highlighted, however many lines they span) and captured stdout/stderr (never highlighted). No absolute paths besides those inside stacks, and no hostname.

**Projects** (§5.3): one section per project and file, a project badge on each test and in each section heading, the projects in the meta line, and a second filter, by project, with a count per project. The project filter works with CSS alone like the outcome filter, and the two combine; the rules for it are generated per run but contain only project numbers (radio `p-<n>`, `data-project="<n>"`), never names, which appear only as escaped text. The script keeps the project in the hash (`#failed&project=1`). Without projects the report is unchanged.

**Readable without JS.** All content is server-rendered HTML; `<details>` gives expand and collapse. The outcome filters are radio buttons that CSS alone applies (`:has()`), so they work with scripts off too, including the "No tests match the filter" message when an outcome has no tests. The script only adds a title search and keeps the chosen filter in the URL hash. Light and dark themes follow `prefers-color-scheme`.

**Escaping and injection.** Every piece of run data (titles, file names, messages, stacks, `expected`/`actual`, output, the report title) goes through one `escapeHtml()` that escapes `& < > " '`, strips ANSI CSI colour sequences and drops control characters and lone surrogates, and it only ever lands in text or double-quoted attributes. Numbers (counts, workers, shard, retries, attempt and worker indexes) go through `num()`, which prints anything that is not a finite number as `?`, since a stored `RunResult` read from disk can hold any type. **No run data is embedded as JSON or inside the `<script>` block**: the script is a constant in the package, so there is nothing that could break out of it. As defence in depth, a `Content-Security-Policy` meta tag allows only that script (by its SHA-256 hash) and inline styles, and forbids every request (`default-src 'none'`), so even an escaping bug could neither run injected script nor load anything.

**Secrets.** The runner masks before reporters see anything (§7), as for JUnit. `toHtml` additionally runs `maskSecrets()` over the result and the `title` option, so a caller that builds a report from a stored `RunResult` in a process that registered secrets still gets them masked.

**Size.** The fixed part (CSS, script, summary) is about 9 KB and a clean passing test about 0.36 KB of markup. Measured for 1,000 tests in 50 files: 368 KB when all pass; 469 KB with 5 % failed (two attempts each, with an assertion error and two lines of output), 5 % flaky and 5 % skipped; 1.6 MB when every test fails twice. A clean passing test is rendered as one line (no attempt list) to keep this down. Captured output is capped per stream and attempt at 64,000 characters (the first and last 32,000 are kept, with a note of how much was left out), so one chatty test cannot make the file unusable. Splitting into a data file plus viewer, or paging, is only worth it for far larger runs and would cost the single-file property.

## 7. Secrets

`registerSecret(text)` adds `text` to a process-wide set, kept on `globalThis` under `Symbol.for('prismtest.secrets')` (like the collector, so every copy of core in a process shares it); `maskSecrets(value)` replaces every occurrence of each registered secret by `***` inside the strings of a value (arrays and plain objects walked; keys untouched). `act()` registers the text of every `type` action with `secret: true` and of every `type` into a password field.

- **Only free text is masked**: error messages, stacks, details, `expected`/`actual`, and captured output. Message types, file paths, test indexes, stream names, error names and codes are routing data and vocabulary; masking them broke routing (a secret `testEnd`, or a secret that is part of the test directory's path). Test titles are authored text and are not masked either.
- **Minimum length.** Secrets shorter than 4 characters (`MIN_SECRET_LENGTH`) are ignored, because masking `e` or `End` would garble every report; `PRISM_DEBUG=1` prints a note (without the secret) when one is ignored. Auto-wait still masks short typed text in its own errors (auto-wait.md §2.3).
- **Scope.** On the host, secrets belong to one run: `config.secrets` plus what workers register while it runs (a worker sends each new secret to the host over IPC, so the host also masks raw stdout/stderr and crash reports). Worker processes live for one run, so their process-wide registry is per run too. A host process that calls `runTests` twice does not carry secrets over.
- **Split output.** A secret can arrive in two writes (`'hunt'`, then `'er2'`). Output streams (captured output per test, and each worker's raw stdout and stderr) are masked as streams: each chunk is masked together with the text held back before it, and the last `longest secret - 1` characters are held back, so no prefix of a secret that the next chunk could complete is ever emitted. What is held back is released when a test begins or ends and when the worker closes. The raw stderr tail kept for crash messages (4,000 characters) is masked before it is trimmed, and after a trim its first, partial line is dropped, so a cut cannot leave a fragment of a secret.
- **Cookies (P0-25e).** Every cookie value is masked in reports, whatever its length, but short values are not secrets (masking `true` everywhere would garble reports). Two mechanisms: (1) `serializeError` masks cookies where they are structured data: cookie objects (a string `name`, a `value` that is a string or a BiDi `{ type, value }`, plus a cookie field such as `domain`, `path`, `url`, `httpOnly`; `SessionCookie`, CDP cookies including the `setCookies` form with only a `url`, BiDi and jar cookies) and `cookie`/`set-cookie` headers in `details`, `expected` and `actual` get `value: '***'` and `sid=***; Path=/`. Headers are found as properties of plain objects, keys of `Map`s, entries of `Headers` (masked copies), `[name, value]` tuples and Node.js raw header lists: in an array of even length with a string at every even index, whatever follows `cookie`/`set-cookie` is masked, `=` or not (`[['cookie', '7']]`, `['Cookie', '7', 'Host', 'x']`; the safe side: `['cookie', 'accept']` shows as `['cookie', '***']`); in any other array, a string with `=` or a list of `Set-Cookie` lines after such a name is masked (`Object.entries(headers)` gives `['set-cookie', ['sid=7; Path=/']]`). Several `Set-Cookie` values joined by new lines or by `, ` (`Headers.get('set-cookie')`) are each masked; the comma of `Expires=Wed, 21 Oct 2015 …` is not a separator. A cookie without a name (`Cookie: 7`) becomes `***`. An object met twice, or in a cycle, maps to the same masked copy. The cookies found there are masked in that error's message and stack as `name=value` pairs and as printed `value` fields (`value: '7'` in any of `'`, `"` and `` ` ``, escaped as `util.inspect` escapes it, and `"value":"7"`: the forms of an `AssertionError` diff and of JSON, on any object: the safe side), never as bare words; (2) the registry also holds cookie **pairs** (`registerCookiePair(name, value)`, called by `registerCookieSecrets` for values it does not register as secrets and by `@prismtest/api`'s cookie jar for every cookie it stores): `maskSecrets` masks a known pair, `sid=7` → `sid=***`, but not `xsid=7`, `sid=70`, `sid=7.5` or the bare `7`. Where it is ambiguous it masks too much rather than too little: the name is the whole run of name characters before `=`, or else the part after the last punctuation in it (`?a=1&sid=7`, `` `sid=7` ``, `#sid=7`, and so also `a.sid=7`); a value followed by punctuation and then the end or a character that cannot be part of a value is masked (`sid=7.`, `sid=7/`, `|sid=7|`). Workers send new pairs to the host like secrets (`{ type: 'cookie', name, value }`). A stream holds back `longest pair + 1` characters (the pair and the character after it) and leaves a pair at the very end of a chunk unmasked until the next chunk shows whether the value goes on (a value followed by punctuation at the end of a chunk is masked at once). It keeps the last `maxLength` characters it emitted as context, so a name at the start of the held-back text is known to be whole (`x` emitted, then `sid=7;`, is `xsid=7;`) and a pair cut by a flush after its `=` (`note sid=`, flush, `7;`) is still masked. Text after a flush goes to another test, so a name may also start right there (`x`, flush, `sid=7;` is masked). At most `maxCookiePairs` pairs per registry (default 10,000; load tests store a cookie per virtual user); past that, new pairs are masked only structurally.
  - **Cap (P0-32).** `maxCookiePairs` is a run setting: `prism.config.ts` (`maxCookiePairs: 50_000`) or the `runTests` option of the same name, a whole number >= 1 (0 or a fraction is a usage error naming the key). The host sends it to each worker in its `init` message; each worker's registry keeps at most that many, and the host's registry, which holds every worker's pairs to mask raw output and crash reports, keeps that many times `workers` (so 4 workers of 3,000 pairs each under the default do not make the host drop any). The first new pair a registry refuses (a known pair, an invalid name or an empty value does not count) makes the run emit one Node.js process warning, code `PRISM_COOKIE_PAIR_CAP` (`COOKIE_PAIR_CAP_WARNING_CODE`, exported by `@prismtest/core`): a worker that reaches the cap sends `{ type: 'cookieCap' }` and the host warns once per run however many registries reach it. The warning says the run reached `maxCookiePairs (N)`, the caps of a worker and of the runner, what stays masked (structured cookie data) and what does not (`name=value` in other text), and to raise `maxCookiePairs` in `prism.config.ts`. It goes to the host's stderr (Node's default) and to `process.on('warning')` listeners; it is not a run error and does not fail the run. A warning, not a reporter event: the runner has no warning channel for reporters yet. Outside the runner's test workers the setting does not apply: a script calling `registerCookiePair` uses its process registry with the default cap. Load tests do not read `prism.config.ts` (there is no `prism load` command yet): `runLoadTest` (`@prismtest/perf`) runs virtual users in worker threads, each with its own registry, and takes its own `maxCookiePairs`, from `loadTest({ maxCookiePairs })` or the `runLoadTest` option (which wins), default 10,000, applied in every thread (P0-35, load-engine.md "Cookie-pair cap"). The first thread that reaches it makes the load run emit the same `PRISM_COOKIE_PAIR_CAP` warning, once per run. Raising the cap costs memory per pair (its text plus a hash entry); masking time does not grow with the number of pairs (Cost, below).
  - **Cost.** Adding a pair is O(1) amortised (a hash insert, plus a sorted insert into its name's few distinct value lengths). Masking scans the text once: at each `=` it reads the name to its left (at most the longest name plus one character), looks it up, and tries that name's value lengths longest first; it does not loop over the pairs. `benchmarks/cookie-mask/` measures it (`pnpm exec vitest bench --run benchmarks/cookie-mask/`; mean of 3 runs on a 2-vCPU cloud VM, Node 22.23, before → after the review fixes): 10,000 values under one name registered in 1,232 → 1.1 ms; 1 MB of output with 10,000 names masked in 10,718 → 3.2 ms; 10,000 `console.log` chunks through a `MaskingBuffer` with 10,000 names in 3,129 → 6.9 ms (0.31 → 0.0007 ms a chunk), with one name and 10,000 values in 493 → 5.1 ms; a 100 KB `Cookie` header of spaces in 5,115 → 0.06 ms. Unit tests bound each of these (secrets.test.ts, cookie-mask.test.ts).
  - **Cookies printed as JSON (P0-33).** `maskSecrets` (and so captured output, raw output and error text) also masks the `value` of every JSON object whose `name` is a registered cookie name, whatever the value (one past the cap, or a newer value of that cookie): `{"name":"sid","value":"7"}` → `{"name":"sid","value":"***"}`, compact or pretty-printed (`JSON.stringify(cookies, null, 2)`), in either member order (when the object is valid JSON; see the limits for a token that is not JSON before `name`), inside free text, and the string `value` of a BiDi value object (`"value":{"type":"string","value":"7"}`). Only string members with the keys written exactly `"name"` and `"value"` count; a `name` in a nested object or under another key does not (`{"user":{"name":"sid"},"value":"7"}` stays). The text is not JSON as a whole, so the scan follows only what is shaped like JSON: a `{` opens an object only when the next character that is not white space is `"` or `}` (so `util.inspect`'s `{ msg: 'say "hi' }` is skipped), and inside an object every token must be where JSON puts it (key, `:`, value, `,` or the end; strings with their escapes, numbers, `true`/`false`/`null`, nested objects and arrays). On anything else, including a raw line break in a string, the scan drops the objects it is in and starts again right after the last string it read, so a stray quote earlier on the line (`{a "b} {"name":"sid","value":"7"}`) cannot hide a later cookie. Two lenient additions keep common near-JSON masked: `NaN`, `Infinity` (as JavaScript prints them) and the no-break space and byte order mark count as JSON tokens and white space; and when the scan drops objects because of a token that is not JSON (a JSONC comment `// …` or `/* … */`, any other odd character) and one of them, the innermost first, has a `name` that is a registered cookie name and no masked value yet (so a token inside a nested member such as `"attrs":{"a":1 // c` counts), every `"value": "…"` starting within the next 256 characters is masked before they are dropped: the scan cannot tell one in a comment (`// was "value": "x"`) or in an unrelated object from the real member, so it masks them all (the safe side); one already `***` stays, and a BiDi `"value":{` is passed over and its inner `"value":"7"` masked. Bounded (a fixed window, at most 64 frames, and it stops at a string that does not end), so a run of such failures stays linear. It follows at most 64 levels of nesting; deeper text is dropped the same way and scanned again from inside, so memory stays small (1 MB of `{` or of `{"a":` costs about 25–50 ms and no frames), but the members of an object after a member nested deeper than that are not read (`{"name":"sid","deep":<65 levels>,…,"value":"7"}` stays when the value is more than 256 characters past the cut). The safe side: any list of `{"name", "value"}` objects is masked by its names, so with a cookie named `theme`, `lang` or `token`, the entry of that name in a form-field list or in a HAR file's `headers`, `queryString` or `postData.params` (which use exactly this shape) is masked too. The look-ahead after a token that is not JSON ignores object boundaries, so it can mask a `"value"` string of a later, unrelated object within those 256 characters (`{"name":"sid" #} {"user":"x","value":"public"}` masks `public`). Cost: one `includes` per text, and a single pass from the first `{` only when both `"name"` and `"value"` occur, so log lines without them cost nothing more. Same benchmark (noisy 2-vCPU VM shared with other jobs, Node 22.23, min of 3 runs of 3): 1 MB of single-line JSON cookies with 10,000 names, 0.01 ms (nothing masked) → 9–12 ms; 338 KB of pretty-printed JSON, 0.004 → 4–6 ms; the plain-text cases above unchanged within noise. cookie-mask.test.ts bounds the 1 MB case and the brace-heavy inputs.
  - **Known limits.** Masking is not complete. These stay readable: a cookie's value in other text that is not `name=value` (`sid: 7`, `util.inspect`'s `{ name: 'sid', value: '7' }`), unless it is a registered secret or the same error's structured data held that cookie (then its `value` field is masked in the message); a cookie printed as JSON whose name was never registered (only the error's own structured cookies count then), whose `name` or `value` is not a plain string member of the same object, that is JSON inside a JSON string (escaped quotes, `"{\"name\":…}"`), or that is split across two writes of a stream (each write is scanned with the few characters held back before it, not with earlier output); pretty-printed JSON with a prefix on every line (a prefixed child-process or `docker compose` log, `[w1] {` / `[w1]   "name": "sid",`: the `{` is not followed by `"`, so it is not read as JSON); a cookie object whose `value` comes more than 256 characters after a token that is not JSON (a long JSONC comment), or more than 256 characters after a member nested more than 64 levels deep; a cookie object with a token that is not JSON before its `name` member (`{"value":"7", // c` then `"name":"sid"}`: the name is not known when the scan drops the object); cookie data that is not shaped like a cookie or a header (`{ sid: '7' }`, `Map { 'sid' => '7' }`); a value printed by `util.inspect` across lines (long strings split as `'…' +`); pairs whose name holds characters outside the RFC 6265 token set, or a `'` (`util.inspect` quotes strings with it); the URL-encoded or decoded form of a registered value (`a%3Db` is not linked to `a=b`); pairs past the `maxCookiePairs` cap (default 10,000; the run warns once); output printed before the cookie was registered (as for secrets, below). `hideCookieValueInInspect` hides the value only in `util.inspect` of that object: `JSON.stringify`, a spread copy (`{ ...cookie }`) and `structuredClone` show the real value. `details` go through a JSON round trip first, so a `Map` or `Headers` there prints as `{}`.
- **Timing.** Masking applies from the moment a secret is registered. Output a test printed *before* the `act()` call that registered a secret is not masked; pass secrets you know up front (tokens, passwords from the environment) in `config.secrets`.

## 8. Error messages

Configuration errors are `invalid-request` and say what was wrong and how to fix it, for example: `runTests() option "workers" must be a whole number >= 1, but got 0. Use workers: 1 to run files one after another.`, `No test files found in /repo/tests matching **/*.{test,spec}.{ts,…} (ignoring **/node_modules/**). Check testDir and testMatch.`, `Fixture "db" is a test fixture, but worker fixture "server" asks for it. Worker fixtures can only use other worker fixtures; make "db" a worker fixture or "server" a test fixture.`

## 9. Split and follow-ups

This PR is the first slice. Proposed sub-tasks:

| ID | Scope | Acceptance |
| --- | --- | --- |
| **P0-07a** (this PR) | `test`/`describe`/hooks/fixtures/retries/timeouts, worker processes, file sharding, reporter API, JUnit reporter, secret masking, auto-wait mapping | Vitest tests for each behaviour, including a real multi-worker run that produces JUnit XML with expected/actual and no secret text |
| **P0-07b** | `@prismtest/reporter-html`: one static, self-contained HTML file (inline CSS/JS, no external assets) with a summary, filters by outcome, per-test attempts, errors with `Expected:`/`Received:`, output; masked like JUnit | Unit tests on the generated HTML (escaping, expected/actual, flaky attempts, no secret text); an end-to-end run through `runTests` |

Later follow-ups, not P0-07: one `expect` for values and locators (auto-wait.md §5); dropping the `module.register()` fallback once the floor is 22.15 (§5.1); global `only`; test-level sharding; fixture overrides that use the parent's value; `testInfo.attach()` for screenshots and traces (CORE-9, RUN-3 trace viewer); per-test reporting of skipped or shortened waits (principle 5); `htmlReporter({ open: true })` and `prism report` to open the HTML report (§6.2).
