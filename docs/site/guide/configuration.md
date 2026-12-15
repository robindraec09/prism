# Configuration

`prism test` reads its options from `prism.config.ts` (or `.mts`, `.js`, `.mjs`) in the current folder, or from the file given with `--config`. Wrap the object in `defineConfig` for types and editor completion.

<<< @/examples/config/prism.config.ts

Every option is optional. Command-line flags win over the config. An unknown option is an error that suggests the closest one, for example `Unknown option "retry" in prism.config.ts. Did you mean "retries"?`

## Runner options

| Option | Default | What it does |
| --- | --- | --- |
| `testDir` | the config file's folder | Where to look for tests, relative to the config file |
| `testMatch` | `**/*.{test,spec}.{ts,mts,cts,js,mjs,cjs}` | Globs of test files, relative to `testDir` |
| `testIgnore` | `**/node_modules/**` | Globs to leave out |
| `workers` | half the CPUs, at least 1 | Worker processes. `--workers` |
| `retries` | `0` | Retries of a failed test. `--retries` |
| `timeoutMs` | `30000` | Time limit of each test phase; `0` means none. `--timeout` |
| `actionTimeoutMs` | `10000` | Auto-wait timeout of each action |
| `expectTimeoutMs` | `5000` | Timeout of retrying assertions |
| `forbidOnly` | `true` when `CI` is set | Fail the run on `test.only`. `--forbid-only` |
| `grep` | | Run only tests whose describe and test titles match. `--grep` |
| `shard` | | Run one shard of the files. `--shard 1/4` |
| `reporters` | `['list']` | `list`, `junit`, `html`, a path or a package. `--reporter` |
| `secrets` | | Text to mask as `***` in every report. Empty entries are dropped |
| `execArgv` | | Extra Node.js flags for the workers |
| `workerWatchdogMs` | 2 × `timeoutMs` + 5 s; `0` when `timeoutMs` is `0` | How long a worker may block its event loop before it is stopped. `0` turns the watchdog off |

## `use`: what tests launch

`use` holds the defaults of the `app` fixture and of every `launch()` call. Options passed to `launch()` win.

| Key | What it does |
| --- | --- |
| `platform` | `web` or `chromium` today. `android` is registered but not usable yet; see [Android](/quick-start/android) |
| `headless` | `true` or `false` |
| `baseUrl` | Base of relative URLs in `app.navigate()`. Must be an absolute `http:`, `https:` or `file:` URL |
| `device`, `app` | For mobile platforms (planned) |
| `timeoutMs` | Launch time limit |
| driver options | Passed to the driver unchanged, for example Chromium's `executablePath` or `viewport` |
| `api` | Options of the `api` fixture; see [API testing](/quick-start/api) |

`use` must be plain data (strings, numbers, booleans, arrays, plain objects), because it is sent to the worker processes. Options that need code belong in a fixture that calls `launch()`.

::: tip Secrets
The user name and password in `baseUrl` are masked in reports. So are `use.app.env` values (mobile, planned) whose names look secret (`API_TOKEN`, `DB_PASSWORD`). Add anything else to `secrets`.
:::

## Reporters

| Name | Output |
| --- | --- |
| `list` | One line per test and a summary, on the console. The default |
| `junit` | JUnit XML. Options include `outputFile` and `suiteName` |
| `html` | One self-contained, offline HTML file per run. Options include `outputFile` and `title` |

A custom reporter is a path to a module, a scoped package (`@acme/prism-reporter`) or a package named `prism-reporter-*`. Its default export is a reporter object or a function that takes options and returns one.

::: info Planned
An Allure reporter and a trace viewer are planned (requirement RUN-3).
:::
