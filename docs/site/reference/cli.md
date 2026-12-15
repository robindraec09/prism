# CLI reference

::: info Stub
This page lists the commands that exist today. A full reference, generated from the CLI's own help, is planned.
:::

```sh
npx prism --help
npx prism help test
npx prism --version
```

## `prism test [filters...]`

Runs tests. `filters` keep only test files whose path contains one of the strings.

| Option | Config key | What it does |
| --- | --- | --- |
| `-c, --config <file>` | | Config file. Default: `prism.config.{ts,mts,js,mjs}` in the current folder |
| `-j, --workers <n>` | `workers` | Worker processes |
| `--retries <n>` | `retries` | Retries of a failed test |
| `--timeout <ms>` | `timeoutMs` | Time limit of each test phase |
| `--shard <i>/<n>` | `shard` | Run shard `i` of `n` |
| `--reporter <name>` | `reporters` | `list`, `junit`, `html`, a path or a package. Repeatable or comma-separated |
| `--forbid-only` | `forbidOnly` | Fail on `test.only` (on by default when `CI` is set) |
| `-g, --grep <regex>` | `grep` | Only tests whose describe and test titles match |
| `--debug` | | Show stack traces of CLI errors |

Command-line options win over the config.

**Exit codes:** `0` every test passed (flaky ones included), `1` a test failed or there was a run error, `2` a usage or config error.

## `prism doctor`

Checks this machine for web, Android and iOS testing: Node.js, a Chrome or Chromium browser, Java, the Android SDK, adb and devices, and Xcode on macOS.

| Option | What it does |
| --- | --- |
| `--require <group>` | Make `web`, `android` or `ios` checks fail the command. Repeatable or comma-separated |

Only Node.js is required by default. The command exits `1` when a required check fails, else `0`. It makes no network calls.

## Planned commands

Not built yet: `prism load`, `prism devices`, `prism inspect`, `prism import`, `prism report`, `prism trace`, `prism snapshots approve`, `prism heal apply`.
