# prismtest

The Prism package you install: the `prism` command line and the public API for tests and config
files (P0-08). See [`docs/design/cli.md`](../../docs/design/cli.md).

```sh
npm install --save-dev prismtest
npx prism doctor       # is this machine ready for web, Android and iOS testing?
npx prism test         # run the tests
```

## Writing tests

```ts
// tests/cart.test.ts
import { test } from 'prismtest';

test.describe('cart @smoke', () => {
  test('starts empty', () => {
    const cart: string[] = [];
    if (cart.length !== 0) throw new Error('cart is not empty');
  });
});
```

`prismtest` re-exports a small part of `@prismtest/core`: `test`, `expect`, `by`, `runTests`,
`registerSecret`, `PrismError`, `PrismAssertionError`, `isPrismError`, `formatTestError` and the
reporter and result types. `launch()` follows with P0-18.

## Config

`prism test` reads `prism.config.ts` (or `.mts`, `.js`, `.mjs`) from the current directory, or the
file given with `--config`. Unknown options are an error that suggests the closest one.

```ts
// prism.config.ts
import { defineConfig } from 'prismtest';

export default defineConfig({
  testDir: 'tests', // relative to this file
  retries: process.env.CI ? 2 : 0,
  workers: 4,
  timeoutMs: 30_000,
  reporters: ['list', ['junit', { outputFile: 'test-results/junit.xml' }]],
  secrets: [process.env.API_TOKEN], // masked in every report
});
```

A `.ts` config needs Node.js 22.18 or later, or `NODE_OPTIONS=--experimental-strip-types` on 22.12
to 22.17.

## `prism test [filters...]`

| Option | |
| --- | --- |
| `filters...` | Only test files whose path contains one of these strings |
| `-c, --config <file>` | Config file |
| `-j, --workers <n>` | Worker processes |
| `--retries <n>` | Retries of a failed test |
| `--timeout <ms>` | Time limit of each test phase |
| `--shard <i>/<n>` | Run shard `i` of `n` |
| `--reporter <name>` | `list`, `junit`, `html`, a path, a scoped package or `prism-reporter-*`; repeatable or comma-separated |
| `--forbid-only` | Fail on `test.only` (on by default when `CI` is set) |
| `-g, --grep <regex>` | Only tests whose describe and test titles match |
| `--debug` | Show stack traces of errors |

Command-line options win over the config. Exit codes: `0` passed, `1` a test failed or there was
a run error, `2` a usage or config error.

Reporters by name: `list` (built in, the default), `junit` (`@prismtest/reporter-junit`), `html`
(`@prismtest/reporter-html`). A custom reporter is a path (from the current directory on the
command line, from the config file's directory in the config), a scoped package
(`@acme/prism-reporter`) or a package named `prism-reporter-*`; its default export is a reporter or
a function `(options) => Reporter`. Other bare names are rejected rather than imported.

## `prism doctor`

Checks Node.js, a Chrome/Chromium browser, Java, the Android SDK, adb and connected devices, and
Xcode on macOS. Every line is `ok`, `warn` or `fail` with a fix. Only Node.js is required by
default; `--require web,android,ios` makes those groups fail the command too, for CI images.
`--require ios` fails on Linux and Windows, because iOS testing needs macOS. Doctor runs local
commands only: no network calls, no telemetry. It prints versions, the paths of the browser it
found, adb, the Android SDK, `JAVA_HOME` and Xcode, and device serials and models; no other
environment variable values (never the value of `PRISM_CHROMIUM_PATH`).
