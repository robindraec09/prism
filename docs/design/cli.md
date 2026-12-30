# Design note: `prism` CLI v0 (`prism test`, `prism doctor`)

| | |
| --- | --- |
| Task | P0-08; P1-03 (`--project`, `projects`) |
| Requirements | EMU-5 (`prism doctor`), RUN-1 and RUN-3 through `prism test` |
| Status | Draft, for review |
| Code | `packages/prismtest/src/*.ts`; `grep` and `fileFilters` in `packages/core/src/runner` |

## 1. Package

`prismtest` is the package users install. It holds the `prism` binary (`bin: { prism: ./dist/bin.js }`) and re-exports a small, explicit part of `@prismtest/core`:

| Export | From |
| --- | --- |
| `test` (with the built-in `app` fixture), `expect`, `by`, `launch`, `runTests`, `registerSecret`, `PrismError`, `PrismAssertionError`, `isPrismError`, `formatTestError` | `@prismtest/core` |
| types `App`, `LaunchOptions`, `LaunchConfig`, `Reporter`, `RunConfig`, `RunResult`, `TestCaseResult`, `TestAttemptResult`, `TestInfo`, `WorkerInfo`, `TestDetails`, `TestType`, `Locator` | `@prismtest/core` |
| `defineConfig`, `PrismConfig`, `ProjectConfig`, `ReporterSpec`, `listReporter`, `ListReporterOptions` | `prismtest` itself |

The rest of core (driver interface, protocol types, `act`, locator internals, the driver registry) stays in `@prismtest/core` for driver and plugin authors. Importing `prismtest` registers its bundled drivers (`web`, `chromium`, `android`) for `launch()` (launch.md §3).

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
| `--reporter <name>` | `reporters` | Repeatable, or comma-separated (`--reporter list,junit`). Replaces the config's list; a name that the config also lists keeps the config's options. Paths resolve from the current directory (§5). |
| `--forbid-only` | `forbidOnly` | Fail the run if any `test.only` / `describe.only` is used. |
| `-g, --grep <regex>` | `grep` | Run only tests whose describe and test titles match (§4). |
| `-p, --project <name>` | `projects` | Run only this project (P1-03, runner.md §5.3); repeatable. Projects run in config order whatever the order of the flags. A name that is not in the config's `projects` is a usage error (exit code 2) with the closest name: `--project "chromuim" is not a project in prism.config.ts. Did you mean "chromium"? Projects: chromium, firefox.`; so is `--project` with a config that has no projects. Not split at commas: a project name may contain one. |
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
  use: { baseUrl: 'http://localhost:3000' },
  projects: [
    { name: 'chromium', use: { platform: 'web', headless: true } },
    { name: 'pixel', use: { platform: 'android', device: 'emulator-5554' } },
    { name: 'api', testMatch: 'api/**/*.test.ts' },
  ],
});
```

`PrismConfig` holds the serialisable part of `RunConfig`: `testDir`, `testMatch`, `testIgnore`, `workers`, `retries`, `timeoutMs`, `actionTimeoutMs`, `expectTimeoutMs`, `forbidOnly`, `grep`, `shard`, `reporters`, `secrets` (undefined and empty entries are dropped, so unset environment variables are harmless), `execArgv`, `workerWatchdogMs`, `use` (launch defaults for the `app` fixture and `launch()`; plain data only, checked as in launch.md §5) and `projects` (P1-03: `{ name, use?, testMatch? }` each; names unique and non-empty, unknown keys rejected with the closest one, each `use` checked like the top-level `use`, `api` included; runner.md §5.3). `testDir` is resolved from the config file's directory, so `prism test` behaves the same from any working directory when `--config` is given.

- `defineConfig(config)` returns its argument unchanged; it exists for types and editor completion.
- The file's default export must be the config object. Unknown keys are an error that lists the known ones and suggests the closest (`Unknown option "retry" in prism.config.ts. Did you mean "retries"?`). Values are type-checked with the same kind of message.
- Two config files in one directory (`prism.config.ts` and `prism.config.js`) are an error rather than a silent pick.
- A `.ts` config is loaded with Node's type stripping. Node 22.12 to 22.17 need `--experimental-strip-types` for that (`NODE_OPTIONS=--experimental-strip-types prism test`); the error says so, and suggests a `.mjs` config. Test files are not affected: the runner adds the flag to its workers (runner.md §5).

## 4. Filters (core changes)

Two `RunConfig` options are added to `runTests` so the CLI does not filter behind its back:

- **`fileFilters: string[]`**: a file is kept when its absolute path, with `/` separators, contains one of the strings. `prism test cart` and `prism test tests/cart.test.ts` both work; a `\` in a filter is read as `/`. Applied after `testMatch`/`testIgnore` and before sharding. No file left is a run error that names the filters and how many files were found.
- **`grep: RegExp | string`**: a test runs when its describe titles and its title, joined with spaces, match. A string is compiled with `new RegExp`; the `g` and `y` flags are dropped (they make `test()` stateful). Tests that do not match are left out of the run and of every report, as if they were not in the file; a describe with no matching test runs no hooks. The host sends the pattern to the workers, which filter after collecting a file. No matching test in the whole run is a run error (`No tests match grep /x/ in 3 file(s) …`), so a typo cannot make CI green; with `--shard` the check is skipped, because a shard may hold no match while the others do. `only` focuses among the tests grep kept.

## 5. Reporters by name

`reporters` entries are a name, `[name, options]` or a `Reporter` object (config files only). Default: `['list']`.

| Name | Module | Export |
| --- | --- | --- |
| `list` | built into `prismtest` | `listReporter` |
| `junit` | `@prismtest/reporter-junit` | `junitReporter` |
| `html` | `@prismtest/reporter-html` | `htmlReporter` |
| a path (`./x.mjs`, `../x.js`, absolute, `file:` URL) | that module | default export |
| a scoped package (`@acme/prism-reporter`) or `prism-reporter-*` | that package | default export |
| any other bare word (`dot`, `json`) | none: an error, `Unknown reporter "dot". Built-in reporters: list, junit, html. …`, with a "did you mean" | |

A custom reporter module's default export is a `Reporter` object or a function `(options) => Reporter`.

**Why bare words are not packages.** Importing any unknown name as an npm package would let `--reporter dot` run whatever package called `dot` happens to be installed (hoisted dependencies included), and the missing-package error would tell users to install an unrelated package. So only scoped names and the `prism-reporter-*` convention are imported as packages.

**Relative paths.** A path given with `--reporter` resolves from the current directory, like `--config` and file filters. A path inside the config file resolves from the config file's directory. When a `--reporter` value equals an entry in the config (a string, or the name of a `[name, options]` pair), the config's entry is used, options and resolution included.

**Package resolution.** Packages are looked up from the project first, walking up `node_modules` from the config directory:

1. the package's `exports` for `.` or the exact subpath, with the `import`, `node` or `default` condition (nested conditions and arrays included), else `main`, else `index.js` (this finds ESM-only packages, which Node's `require` resolution rejects);
2. otherwise Node's CommonJS resolution from the config directory (`createRequire`), which adds `exports` patterns (`./*`), `require`-only packages and extension guessing for subpaths without `exports`.

Limits: an `exports` pattern or subpath offered only under `import` is not found, and neither step reads `imports` or custom conditions; the error names the package directory and suggests a path to the reporter file instead. A package that is not in the project is imported from `prismtest`'s own dependencies (that is how `junit` works without installing anything). A missing package is a usage error: `The "html" reporter needs the package @prismtest/reporter-html, which is not installed. Install it with: npm install --save-dev @prismtest/reporter-html`. `@prismtest/reporter-html` (P0-07b) is a dependency of `prismtest`, so `html`, like `junit`, works without installing anything; the message only appears if the package is missing.

**`list` reporter.** One line per attempt (`✓`, `✘`, `-` for skipped; `(retry #1)` after a retry; duration), run errors as they happen, then every failed and flaky test with `formatTestError` output and its captured stdout/stderr, then a summary (`3 passed, 1 flaky, 1 failed, 2 skipped (4.1s)`). Output a test writes is shown with its failure, not live; output written outside any test is passed through as it arrives. Colours only when stdout is a TTY and `NO_COLOR` is unset, or when `FORCE_COLOR` is set.

## 6. `prism doctor` (EMU-5)

Checks run locally: they read files and environment variables and run local tools with a 10 s limit each (`java -version`, `adb version`, `adb devices -l`, `emulator -version`, `emulator -accel-check`, `xcodebuild -version`). No network calls and no telemetry. `adb devices` starts the local adb server if it is not running, as every adb command does.

| Group | Check | ok | warn | fail |
| --- | --- | --- | --- | --- |
| node | Node.js version against `prismtest`'s `engines` | satisfies `>=22.12.0` | | older |
| web | Chrome/Chromium (`findChromium`, nothing downloaded) | found (path) | | none found, or `PRISM_CHROMIUM_PATH` is not an executable |
| android | Java | `java -version` ≥ 17 (from `JAVA_HOME` if set) | not found, or older than 17 (SDK tools need 17) | `JAVA_HOME` set but has no `bin/java`; not found while `--require android` |
| android | Android SDK | `ANDROID_HOME`, else `ANDROID_SDK_ROOT` (empty counts as unset; `androidSdkRoot`, the same helper `resolveAdbPath` uses) is a directory | not set | set to a missing directory |
| android | adb | `adb version` runs | | adb cannot run |
| android | Devices | at least one in state `device` | none; or `unauthorized`/`offline` ones (with the fix) | |
| android | Emulator (P1-36) | `$ANDROID_HOME/emulator/emulator -version` runs (version and path) | SDK not set, no emulator binary, or the binary is there but cannot run (names a missing system library); real and cloud devices work without it | |
| android | Acceleration (P1-36) | `emulator -accel-check` reports status 0 (KVM, Hypervisor.framework, WHPX or AEHD); without the emulator, on Linux: `/dev/kvm` is readable and writable | `emulator -accel-check` reports a non-zero status (the fix is specific to the OS); without the emulator: `/dev/kvm` not usable (Linux), not checked (macOS, Windows) | |
| android | System images (P1-36) | at least one in `$ANDROID_HOME/system-images/` for this CPU (`x86_64`/`x86` on x64, `arm64-v8a` on arm64) | none installed, or none for this CPU (with the `sdkmanager` command for one) | |
| ios (macOS only) | Xcode | `xcodebuild -version` runs | | Xcode missing, or only the Command Line Tools are selected |

Each line shows the status, the check, what was found and, unless ok, a `fix:` hint. Elsewhere than macOS the iOS group is not run and a note says so.

**Exit code.** Only the `node` group is required by default. `--require <group>` (repeatable, or comma-separated: `web`, `android`, `ios`) makes a group required, for CI images that must support it. The command exits 1 when a required check fails, else 0; failures in optional groups are listed in the summary with the flag that would make them fatal. A required group also tightens its checks: `--require android` makes missing Java a failure, and `--require ios` on Linux or Windows adds an iOS `fail` ("iOS testing needs macOS") instead of skipping the group.

**Privacy.** The report shows versions; the paths of a browser found by searching standard locations, of adb, of the Android SDK (`ANDROID_HOME`/`ANDROID_SDK_ROOT`), of `JAVA_HOME` and of the selected Xcode; and the serials and models of connected devices. No other environment variable values are printed; the value of `PRISM_CHROMIUM_PATH` never is.

## 7. Testing

- Unit tests: argument parsing (every option, repeatable and comma-separated reporters, shard syntax, errors and suggestions), config validation and loading (`.mjs`, `.ts`, unknown keys, two files, no default export, relative `testDir`), reporter resolution (built-in, custom module by path and from `node_modules`, missing package), the list reporter's output, and every doctor check with injected platform, environment, file system and command runner.
- End to end: the `prism` binary's source (`src/bin.ts`, what `dist/bin.js` is built from) is spawned on a tiny fixture project with a `prism.config.ts`, checking exit codes and output for a passing run, a failing run, `--grep`, file filters, `--reporter junit`, a config error and `--version`.

## 8. Out of scope

`prism load`, `devices`, `inspect`, `import`, `report`, `trace`, `snapshots`, `heal`; watch mode; listing tests (`--list`); percentage worker counts; publishing.
