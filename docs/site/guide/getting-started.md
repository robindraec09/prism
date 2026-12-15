# Getting started

Write a web UI test, run it with `prism test`, and check your machine with `prism doctor`.

## Requirements

- Node.js 22.12 or later. A `prism.config.ts` file needs Node.js 22.18 or later (see [TypeScript config files](#typescript-config-files)).
- Chrome, Chromium or Edge, for web UI tests. Prism uses the browser you have; it downloads nothing.

## Install

::: warning Not on npm yet
Prism is not published yet. Once it is, you will install it with:

```sh
npm install --save-dev prismtest
```

Until then, build it from a checkout and run the CLI with Node.js. The [contributor guide](https://github.com/robindraec09/prism/blob/main/CONTRIBUTING.md#run-the-prism-cli-from-a-checkout) shows how. Wherever these docs say `npx prism`, run `node <checkout>/packages/prismtest/dist/bin.js` instead.
:::

## Write a config

`prism test` reads `prism.config.ts` from the current folder. `use` says what the `app` fixture launches.

<<< @/examples/getting-started/prism.config.ts

## Write a test

Put the test in `tests/`. A test that names the `app` fixture gets a fresh browser page, and the page closes after the test.

<<< @/examples/getting-started/sign-in.test.ts

- `by.label`, `by.role` and `by.text` find elements the way a user sees them.
- `app.fill` and `app.tap` wait for the element before they act.
- `expect(...).toBeVisible()` retries until it passes or the expect timeout (5 s) runs out.
- `{ secret: true }` masks the typed text in reports.

## Run it

```sh
npx prism test
```

The `list` reporter prints one line per test and a summary. The exit code is `0` when every test passed, `1` when a test failed, and `2` for a usage or config error.

Useful options:

```sh
npx prism test sign-in          # only files whose path contains "sign-in"
npx prism test --grep @smoke    # only tests whose titles match
npx prism test --workers 4 --retries 2
```

See the [CLI reference](/reference/cli) for every option.

## Check your machine

```sh
npx prism doctor
```

`prism doctor` checks Node.js, a Chrome or Chromium browser, Java, the Android SDK, adb and connected devices, and Xcode on macOS. Each line is `ok`, `warn` or `fail`, with a fix. It runs local commands only: no network calls, no telemetry.

Only Node.js is required by default. In a CI image, make the groups you need required:

```sh
npx prism doctor --require web,android
```

## Open a second session

`launch()` starts another session with the config's `use` plus your options. Close it yourself.

<<< @/examples/web/two-windows.test.ts

## TypeScript config files

A `.ts` config is loaded with Node.js type stripping. Node.js 22.18 and later do this by default. On 22.12 to 22.17, run:

```sh
NODE_OPTIONS=--experimental-strip-types npx prism test
```

Or name the file `prism.config.mjs`. Test files are not affected: Prism sets the flag for its workers.

## Next steps

- [Configuration](/guide/configuration): every option of `prism.config.ts`.
- [API testing](/quick-start/api): the `api` fixture.
- [Status and roadmap](/project/status): what works today.
