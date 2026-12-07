# Design note: the `prism` CLI and the `prismtest` package

| | |
| --- | --- |
| Task | P0-08 |
| Requirements | EMU-5 (`prism doctor`), RUN-1 and RUN-3 (through `prism test`) |
| Status | Draft, for review |
| Code | `packages/prismtest`, `RunConfig.fileFilter` in `packages/core/src/runner` |

## 1. Package

`prismtest` (PRD: "main package `prismtest`, CLI command `prism`") is what users install:

```sh
npm install --save-dev prismtest
npx prism test
```

- `bin: { "prism": "./dist/cli.js" }`. `cli.ts` starts with `#!/usr/bin/env node`, which `tsc` keeps. On Windows, npm and pnpm do not read the shebang to run the file; they generate `prism.cmd` and `prism.ps1` shims that call `node …/dist/cli.js`, and they only need the shebang to say "node". So one file works on every OS.
- `import { … } from 'prismtest'` re-exports the whole public API of `@prismtest/core` (`test`, `expect`, `by`, `act`, `runTests`, the reporter types, …), plus `defineConfig`, the config types and `listReporter`. The PRD's API sketch imports `test`, `expect` and `by` from `prismtest`.
- Reporters are not re-exported: the PRD does not ask for it, and a reporter package is something you choose. In a config file you name the built-in ones (`'junit'`, §3); in code you import them from their package (`@prismtest/reporter-junit`).
- Dependencies: `@prismtest/core`, `@prismtest/reporter-junit`, and `@prismtest/web` and `@prismtest/android` for the doctor's discovery code (`findChromium`, `parseDevices`). The doctor loads them lazily, so `prism test` does not.

## 2. `prism test [filters…]`

```
prism test [options] [filters...]

  filters                 Run only test files whose path (relative to testDir) contains one of these strings
  -c, --config <file>     Config file (default: prism.config.{ts,mts,cts,js,mjs,cjs} in the current directory)
  -j, --workers <n>       Worker processes
      --retries <n>       Retries of a failed test
      --timeout <ms>      Time limit of each test phase in milliseconds (0: none)
      --shard <i/n>       Run shard i of n (1-based), for example 2/4
      --reporter <names>  Comma-separated: list, junit, html. Replaces the config's reporters
      --forbid-only       Fail the run if any test.only or describe.only is present
  -h, --help              Show this help
```

`util.parseArgs` in strict mode does the parsing (no dependency). Unknown options, a missing value, or a value of the wrong form (`--workers 0`, `--shard 3/2`, `--reporter xml`) are usage errors: exit code 2 with a message that names the option, the value and the accepted form, then `Run "prism test --help" for usage.`

**Filters** are plain substrings, matched against the `/`-separated path relative to `testDir` after `testMatch`/`testIgnore` (`prism test cart checkout/`). This is Vitest's rule. Playwright treats them as regular expressions, which makes `prism test a.b` surprising. They become the new `RunConfig.fileFilter` option, so core reports "no test files … whose path contains "x"" itself.

**`--grep` is not in this slice.** Test titles are only known inside the workers, so filtering by title needs a worker message change and per-title skip semantics; that is P0-08b (§7).

### Precedence

CLI flag > config file > runner default. `--reporter` replaces the config's `reporters` list (Playwright's rule); every other flag replaces one value. Without a config and without `--reporter`, the reporter is `list`.

### Run and exit codes

`prism test` loads the config, builds the reporters, calls `runTests` and maps the result:

| Code | When |
| --- | --- |
| 0 | Every test passed or was skipped. **Flaky tests (failed, then passed on retry) count as passing**; the list reporter and JUnit still show them. |
| 1 | A test failed, or there was a run error (a file that failed to load, a crashed worker, a failing `afterAll`, a reporter error, a forbidden `.only`). |
| 2 | Usage or configuration error: bad flags, a config file that is missing, fails to load or has invalid values, an unknown reporter, `@prismtest/reporter-html` not installed, `runTests` rejecting an option (`workers: 0`), or **no test files found** (a filter or `testMatch` that matches nothing, or an empty shard: nothing ran, so it is a setup problem, not a test failure). |
| 130 / killed by SIGINT | Ctrl+C. See below. |

**Ctrl+C.** The CLI installs no signal handler of its own. While `runTests` runs it handles SIGINT and SIGTERM (runner.md §5): the first one cancels the run, workers tear down their fixtures and kill what they started, running tests fail with `cancelled`, reporters still get `onEnd` (so the list summary prints and the JUnit file is written), and then the runner raises the signal again with its handlers removed, so `prism` ends the way an interrupted process does (exit status 130 in a POSIX shell). A second Ctrl+C kills the workers at once.

## 3. Config file

Found in the current directory as `prism.config.ts`, `.mts`, `.cts`, `.js`, `.mjs` or `.cjs`, or named with `--config`. Two candidates in one directory is a config error ("keep one, or pass --config"); silently picking one hides edits made to the other. The file is loaded with `import()`; its default export is the config (`module.exports` for CommonJS).

```ts
// prism.config.ts
import { defineConfig } from 'prismtest';

export default defineConfig({
  testDir: 'tests',
  workers: 4,
  retries: process.env.CI ? 2 : 0,
  timeoutMs: 30_000,
  reporters: ['list', ['junit', { outputFile: 'test-results/junit.xml' }]],
  secrets: [process.env.API_TOKEN ?? ''],
});
```

`PrismConfig` is `RunConfig` without `signal` (the CLI owns cancellation) and with `reporters` as a list of **reporter specs**:

| Spec | Meaning |
| --- | --- |
| `'list'`, `['list', { color?: boolean }]` | The console reporter (§4). |
| `'junit'`, `['junit', JUnitReporterOptions]` | `@prismtest/reporter-junit`. |
| `'html'`, `['html', options]` | `@prismtest/reporter-html` (P0-07b), loaded only when named. If the package does not resolve, config error: "The html reporter needs @prismtest/reporter-html, which is not installed. Install it, or use --reporter list,junit." The package must export `htmlReporter(options)` (or a default factory). |
| a `Reporter` object | Used as is, for custom reporters. |

Loading third-party reporters by module name (`['my-reporter', {...}]`) is left out: the config file is code, so `import myReporter from 'my-reporter'` and passing the object works today without a resolution rule to design. It is a RUN-6 (plugin API) follow-up.

**Paths are relative to the config file's directory** (the *root*; the current directory without a config file): `testDir` (default: the root) and a reporter's `outputFile`/`outputDir`. The JUnit default becomes `<root>/test-results/junit.xml`. So `prism test -c e2e/prism.config.ts` from the repository root behaves like `prism test` inside `e2e/`.

**Validation.** The default export must be an object. Unknown keys are a config error that lists the known keys (a typo like `worker: 4` must not be ignored). Types of the CLI-owned keys are checked (`reporters` is an array of specs, `fileFilter` an array of strings); number ranges are left to `runTests`, whose `invalid-request` errors already say what is wrong, and the CLI maps them to exit code 2.

**TypeScript config files** load with Node's type stripping, which is on by default from Node 22.18 and 23.6. On older Node (the `engines` floor is 22.12) a `.ts` config is a config error that says to run with `NODE_OPTIONS=--experimental-strip-types`, upgrade Node, or use `prism.config.mjs`. Test files are not affected: the runner adds the flag to its workers. As in workers, type stripping does not read `tsconfig` `paths`, and enums and namespaces are not supported.

## 4. Console reporter (`listReporter`)

One line per finished test attempt, in completion order: a status mark, the file, the title path and the duration (`  ok  cart.test.ts › cart › adds an item (12 ms)`; `FAIL`, `retry` for a failed attempt that will be retried, `flaky`, `skip`). Output that tests write is passed through as it arrives. At the end: each failed and flaky test with its file and line and every failed attempt's error (`formatTestError`, so `Expected:`/`Received:` lines), run errors, and a summary (`3 passed, 1 flaky, 1 failed, 2 skipped (4.2 s)`). Colours only when the stream is a TTY and `NO_COLOR` is not set (`FORCE_COLOR` forces them). ASCII marks, so Windows consoles without UTF-8 show them correctly.

## 5. `prism doctor`

Checks the machine and prints a table of `ok`, `warn`, `fail`, `info` or `skip` rows, each non-`ok` row with a fix. `--json` prints the same data for machines. **No network calls and no telemetry.** It runs a few local commands (`adb version`, `adb devices`, `java -version`, `xcode-select -p`, `xcodebuild -version`, `pnpm --version`, `npm --version`), each with a 10 s limit. `adb devices` starts the local adb server if it is not running, as every adb command does.

| Check | Area | ok | otherwise |
| --- | --- | --- | --- |
| Node.js version against `engines.node` of `prismtest` (`>=22.12.0`) | node | version satisfies | **fail** (always) |
| TypeScript config files (type stripping on) | node | on | warn: `NODE_OPTIONS=--experimental-strip-types` or Node ≥ 22.18 |
| Chromium (`findChromium`: `PRISM_CHROMIUM_PATH`, then Chrome/Chromium/Edge install locations) | web | path and where it came from | warn: install Chrome or set `PRISM_CHROMIUM_PATH`; a `PRISM_CHROMIUM_PATH` that does not exist or is not executable names the path |
| Android SDK (`ANDROID_HOME`, else `ANDROID_SDK_ROOT`) | android | directory exists | warn: install the SDK and set `ANDROID_HOME` |
| adb (`<sdk>/platform-tools/adb`, else `adb` on `PATH`; the same rule as `@prismtest/android`) | android | `adb version` output | warn |
| Android devices (`adb devices`) | android | serials and states | warn when none is ready (`emulator -avd <name>`); skip when adb is missing |
| Java (`$JAVA_HOME/bin/java`, else `java`) for `sdkmanager`/`avdmanager` | android | `java -version` | warn |
| Xcode (`xcode-select -p`, `xcodebuild -version`) | ios | version | info on macOS ("iOS support is in development"); skip elsewhere ("iOS testing needs macOS") |
| Package manager (`npm_config_user_agent`, `pnpm --version`, `npm --version`) | tools | versions found | warn when neither runs |

**Exit codes.** 0 unless a check fails; 1 when one does; 2 for usage errors. By default only the Node.js version can fail, because a machine set up for web testing should not fail the doctor for a missing Android SDK. `--require web,android,ios` turns every non-`ok` result in those areas into `fail` (on Linux, `--require ios` fails with "iOS testing needs macOS"). CI scripts use it to check that a runner has what its jobs need.

`runDoctor(options)` and `formatDoctorReport(report)` are exported for tools; every probe (environment, platform, Node version, file checks, command runner) can be injected, which is how the tests fake a machine.

## 6. Code layout

| File | Role |
| --- | --- |
| `src/cli.ts` | The bin: shebang, `runCli(process.argv.slice(2))`, sets `process.exitCode` |
| `src/main.ts` | `runCli(argv, io)`: subcommand dispatch, `--help`, `--version`, usage and config errors to exit codes |
| `src/args.ts` | `parseTestArgs`, `parseDoctorArgs` (pure, unit-tested) |
| `src/config.ts` | `defineConfig`, `findConfigFile`, `loadConfig`, `validateConfig`, `resolveRunConfig` (merge flags over config) |
| `src/reporters.ts` | Reporter specs to `Reporter` objects, lazy `html` |
| `src/list-reporter.ts` | Console reporter |
| `src/doctor.ts` | Checks, table and JSON output |

## 7. Split and follow-ups

This PR is P0-08 as written, except `--grep`, proposed as **P0-08b**: `--grep`/`--grep-invert` on test titles (worker-side filtering, reported as skipped or left out; decide with the reporter semantics), `--list`, and `--pass-with-no-tests`. Other follow-ups: loading reporters by module name (RUN-6); a resolve hook for `.js`→`.ts` imports inside TypeScript config files (workers have one; the CLI host does not yet); the CommonJS build (tooling.md); `prism devices` and the other PRD commands in their own tasks.
