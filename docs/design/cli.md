# Design note: `prism` CLI v0 (`prism test`, `prism doctor`)

| | |
| --- | --- |
| Task | P0-08 |
| Requirements | EMU-5 (`prism doctor`), RUN-1 and RUN-3 through `prism test` |
| Status | Draft, for review |
| Code | `packages/prismtest/src/*.ts`; `grep` and `fileFilters` in `packages/core/src/runner` |

## 1. Package

`prismtest` is the package users install. It holds the `prism` binary (`bin: { prism: ./dist/bin.js }`) and re-exports a small, explicit part of `@prismtest/core`:

| Export | From |
| --- | --- |
| `test`, `expect`, `by`, `runTests`, `registerSecret`, `PrismError`, `PrismAssertionError`, `isPrismError`, `formatTestError` | `@prismtest/core` |
| types `Reporter`, `RunConfig`, `RunResult`, `TestCaseResult`, `TestAttemptResult`, `TestInfo`, `WorkerInfo`, `TestDetails`, `TestType`, `Locator` | `@prismtest/core` |
| `defineConfig`, `PrismConfig`, `ReporterSpec`, `listReporter`, `ListReporterOptions` | `prismtest` itself |

The rest of core (driver interface, protocol types, `act`, locator internals) stays in `@prismtest/core` for driver and plugin authors. `launch()` joins the list with P0-18.

Dependencies: `@prismtest/core`, `@prismtest/reporter-junit` (so `--reporter junit` works out of the box), `@prismtest/web` (`findChromium`) and `@prismtest/android` (`resolveAdbPath`, `parseDevices`) for `doctor`. The driver packages are imported lazily, only by `doctor`, so `prism test` does not load them. No external dependencies: arguments are parsed with `node:util` `parseArgs`.

## 2. Commands

```
prism test [filters...] [options]   run tests
prism doctor [--require <group>]    check this machine for web, Android and iOS testing
prism --help | --version
```

**`prism test` options**

| Option | Config key | Meaning |
| --- | --- | --- |
| `filters...` | (none) | Keep only test files whose path contains one of these strings (`RunConfig.fileFilters`, §4). |
| `-c, --config <file>` | | Config file; default: the first of `prism.config.{ts,mts,js,mjs}` in the current directory. |
| `-j, --workers <n>` | `workers` | Worker processes. |
| `--retries <n>` | `retries` | Retries of a failed test. |
| `--timeout <ms>` | `timeoutMs` | Time limit of each test phase. |
| `--shard <i>/<n>` | `shard` | Run shard `i` of `n` (1-based). |
| `--reporter <name>` | `reporters` | Repeatable, or comma-separated (`--reporter list,junit`). Replaces the config's list; a name that the config also lists keeps the config's options. |
| `--forbid-only` | `forbidOnly` | Fail the run if any `test.only` / `describe.only` is used. |
| `-g, --grep <regex>` | `grep` | Run only tests whose describe and test titles match (§4). |
| `--debug` | | Print stack traces of CLI errors. |

Command-line values win over the config file, which wins over the runner's defaults. Numbers are checked by the CLI so errors name the flag: `--workers must be a whole number >= 1, but got "abc". For example: --workers 4.`

**Exit codes.** `0`: every test passed (flaky tests included). `1`: a test failed, there was a run error, or a required doctor check failed. `2`: a usage or configuration error (unknown option, invalid value, bad config file, reporter that cannot be loaded). A run interrupted by SIGINT/SIGTERM ends with that signal, as `runTests` re-raises it after the reports are written.

**Errors** print as `prism: <message>` on stderr, without a stack trace; `--debug` (or `PRISM_DEBUG=1`) adds it. Unknown options and commands suggest the closest known one.

## 3. Config file

```ts
// prism.config.ts
import { defineConfig } from 'prismtest';

export default defineConfig({
  testDir: 'tests',
  retries: process.env.CI ? 2 : 0,
  workers: 4,
  timeoutMs: 30_000,
  grep: /@smoke/,
  reporters: ['list', ['junit', { outputFile: 'test-results/junit.xml' }]],
  secrets: [process.env.API_TOKEN],
});
```

`PrismConfig` holds the serialisable part of `RunConfig`: `testDir`, `testMatch`, `testIgnore`, `workers`, `retries`, `timeoutMs`, `actionTimeoutMs`, `expectTimeoutMs`, `forbidOnly`, `grep`, `shard`, `reporters`, `secrets` (undefined and empty entries are dropped, so unset environment variables are harmless), `execArgv` and `workerWatchdogMs`. `testDir` is resolved from the config file's directory, so `prism test` behaves the same from any working directory when `--config` is given.

- `defineConfig(config)` returns its argument unchanged; it exists for types and editor completion.
- The file's default export must be the config object. Unknown keys are an error that lists the known ones and suggests the closest (`Unknown option "retry" in prism.config.ts. Did you mean "retries"?`). Values are type-checked with the same kind of message.
- Two config files in one directory (`prism.config.ts` and `prism.config.js`) are an error rather than a silent pick.
- A `.ts` config is loaded with Node's type stripping. Node 22.12 to 22.17 need `--experimental-strip-types` for that (`NODE_OPTIONS=--experimental-strip-types prism test`); the error says so, and suggests a `.mjs` config. Test files are not affected: the runner adds the flag to its workers (runner.md §5).

## 4. Filters (core changes)

Two `RunConfig` options are added to `runTests` so the CLI does not filter behind its back:

- **`fileFilters: string[]`**: a file is kept when its absolute path, with `/` separators, contains one of the strings. `prism test cart` and `prism test tests/cart.test.ts` both work; a `\` in a filter is read as `/`. Applied after `testMatch`/`testIgnore` and before sharding. No file left is a run error that names the filters and how many files were found.
- **`grep: RegExp | string`**: a test runs when its describe titles and its title, joined with spaces, match. A string is compiled with `new RegExp`; the `g` and `y` flags are dropped (they make `test()` stateful). Tests that do not match are left out of the run and of every report, as if they were not in the file; a describe with no matching test runs no hooks. The host sends the pattern to the workers, which filter after collecting a file. No matching test in the whole run is a run error (`No tests match grep /x/ in 3 file(s) …`), so a typo cannot make CI green.

## 5. Reporters by name

`reporters` entries are a name, `[name, options]` or a `Reporter` object (config files only). Default: `['list']`.

| Name | Module | Export |
| --- | --- | --- |
| `list` | built into `prismtest` | `listReporter` |
| `junit` | `@prismtest/reporter-junit` | `junitReporter` |
| `html` | `@prismtest/reporter-html` (P0-07b) | `htmlReporter` |
| anything else | the name is a module: a relative path from the config file's directory, or a package | default export |

A custom reporter module's default export is a `Reporter` object or a function `(options) => Reporter`. Packages are resolved from the project first (walking up `node_modules` from the config directory, reading `exports`/`main`), then from `prismtest`'s own dependencies. A missing package is a usage error: `The "html" reporter needs the package @prismtest/reporter-html, which is not installed. Install it with: npm install --save-dev @prismtest/reporter-html`. When P0-07b lands, `@prismtest/reporter-html` becomes a dependency of `prismtest` and the `html` row needs no other change.

**`list` reporter.** One line per attempt (`✓`, `✘`, `-` for skipped; `(retry #1)` after a retry; duration), run errors as they happen, then every failed and flaky test with `formatTestError` output and its captured stdout/stderr, then a summary (`3 passed, 1 flaky, 1 failed, 2 skipped (4.1s)`). Output a test writes is shown with its failure, not live; output written outside any test is passed through as it arrives. Colours only when stdout is a TTY and `NO_COLOR` is unset, or when `FORCE_COLOR` is set.

## 6. `prism doctor` (EMU-5)

Checks run locally: they read files and environment variables and run local tools with a 10 s limit each (`java -version`, `adb version`, `adb devices -l`, `xcodebuild -version`). No network calls and no telemetry. `adb devices` starts the local adb server if it is not running, as every adb command does.

| Group | Check | ok | warn | fail |
| --- | --- | --- | --- | --- |
| node | Node.js version against `prismtest`'s `engines` | satisfies `>=22.12.0` | | older |
| web | Chrome/Chromium (`findChromium`, nothing downloaded) | found (path) | | none found, or `PRISM_CHROMIUM_PATH` is not an executable |
| android | Java | `java -version` ≥ 17 (from `JAVA_HOME` if set) | not found, or older than 17 (SDK tools need 17) | `JAVA_HOME` set but has no `bin/java` |
| android | Android SDK | `ANDROID_HOME`/`ANDROID_SDK_ROOT` is a directory | not set | set to a missing directory |
| android | adb | `adb version` runs | | adb cannot run |
| android | Devices | at least one in state `device` | none; or `unauthorized`/`offline` ones (with the fix) | |
| ios (macOS only) | Xcode | `xcodebuild -version` runs | | Xcode missing, or only the Command Line Tools are selected |

Each line shows the status, the check, what was found and, unless ok, a `fix:` hint. Elsewhere than macOS the iOS group is not run and a note says so.

**Exit code.** Only the `node` group is required by default. `--require <group>` (repeatable, or comma-separated: `web`, `android`, `ios`) makes a group required, for CI images that must support it. The command exits 1 when a required check fails, else 0; failures in optional groups are listed in the summary with the flag that would make them fatal.

**Privacy.** Environment variable values are never printed, except the `ANDROID_HOME`/`ANDROID_SDK_ROOT` and `JAVA_HOME` paths. A browser found by searching standard locations is printed; one given by `PRISM_CHROMIUM_PATH` is not.

## 7. Testing

- Unit tests: argument parsing (every option, repeatable and comma-separated reporters, shard syntax, errors and suggestions), config validation and loading (`.mjs`, `.ts`, unknown keys, two files, no default export, relative `testDir`), reporter resolution (built-in, custom module by path and from `node_modules`, missing package), the list reporter's output, and every doctor check with injected platform, environment, file system and command runner.
- End to end: the `prism` binary's source (`src/bin.ts`, what `dist/bin.js` is built from) is spawned on a tiny fixture project with a `prism.config.ts`, checking exit codes and output for a passing run, a failing run, `--grep`, file filters, `--reporter junit`, a config error and `--version`.

## 8. Out of scope

`prism load`, `devices`, `inspect`, `import`, `report`, `trace`, `snapshots`, `heal`; `launch()` and its config (P0-18); watch mode; listing tests (`--list`); percentage worker counts; publishing.
