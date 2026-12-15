# Design note: `launch()`, `App` and the driver registry in `@prismtest/core`

| | |
| --- | --- |
| Task | P0-18 |
| Requirements | CORE-1 (unified session API from one config), RUN-6 (plugin API: drivers) |
| Status | Draft, for review |
| Code | `packages/core/src/launch/*.ts`; `use` in `packages/core/src/runner` and `packages/prismtest/src/config.ts`; bundled drivers in `packages/prismtest/src/drivers.ts` |

## 1. Public API

```ts
// prism.config.ts
import { defineConfig } from 'prismtest';

export default defineConfig({
  testDir: 'tests',
  use: { platform: 'web', headless: true, baseUrl: 'http://localhost:3000' },
});
```

```ts
// tests/checkout.test.ts
import { by, expect, launch, test } from 'prismtest';

test('pays', async ({ app }) => {
  await app.navigate('/cart');
  await app.fill(by.label('Name'), 'Ada');
  await app.tap(by.role('button', { name: 'Pay' }));
  await expect(app.find(by.text('Paid by Ada'))).toBeVisible();
});

test('two windows', async ({ app }) => {
  const admin = await launch({ viewport: { width: 1440, height: 900 } }); // config defaults + this
  try {
    await admin.navigate('/admin');
  } finally {
    await admin.close();
  }
});
```

| Export | Package | Purpose |
| --- | --- | --- |
| `launch(options?)` | core, re-exported by `prismtest` | Starts a session on a registered platform and returns an `App` |
| `App` (type) | core, re-exported | `find`, `tap`, `doubleTap`, `longPress`, `hover`, `type`, `fill`, `clear`, `setValue`, `navigate`, `signInWith`, `screenshot`, `close`; `session`, `info`, `platform` |
| `app` fixture | core's default `test`, re-exported | A fresh `App` per test that names it, launched from `use`, closed after the test |
| `LaunchOptions`, `LaunchConfig` (types) | core, re-exported | Options of `launch()`; the config's `use` |
| `registerDriver`, `resolveDriver`, `registeredDrivers`, `DriverPackage`, `DriverSource` | core only | Driver plugins (RUN-6) |
| `replaceBuiltinDriver` | core only, `@internal` | For `prismtest`'s bundled drivers (§3); plugins use `registerDriver` |
| `createApp`, `setLaunchDefaults`, `getLaunchDefaults`, `checkLaunchOptions`, `BuiltinFixtures` | core only | For plugin authors and for `launch()` outside the runner |

`prismtest` re-exports only `launch` and the `App`, `LaunchOptions` and `LaunchConfig` types (cli.md §1); the two option types are there so users can type a helper that calls `launch()` or a shared `use` object. The registry stays in core for plugin authors.

## 2. `launch(options)`

```ts
interface LaunchOptions extends DriverLaunchOptions { // app, device, headless, timeoutMs, signal
  platform?: string;  // registered name: 'web', 'chromium', 'android', or a plugin's
  baseUrl?: string;   // web: base of relative URLs in app.navigate()
}
launch<TDriverOptions extends object = Record<string, unknown>>(
  options?: LaunchOptions & TDriverOptions,
): Promise<App>;
```

1. Checks the call's options (`invalid-request` naming the option, the value and an example).
2. The platform is the call's, else the defaults'. None is an error that shows both ways to set one and lists the registered names.
3. Resolves the driver (§3).
4. Merges the call's options over the **launch defaults** (the config's `use` in a worker), key by key: a key in the call wins; `undefined` in the call does not erase a default; `app` is replaced as a whole, not merged. When the call names a platform whose driver differs from the driver of the defaults' platform (`android` while `use` says `web`), the defaults are dropped entirely, because their driver-specific options (`executablePath`, …) would not fit. "Same driver" compares the **resolved** driver objects, so `web` and `chromium` share defaults, and so do two names a plugin registered with one driver object (`registerDriver('web', chromium)` while `chromium` still points at the package). Comparing registrations instead would call those different. To compare, `launch()` also resolves the defaults' platform, which may import its package; a defaults platform that cannot be resolved counts as a different driver. **A `use` without a platform applies to every launch, driver-specific keys included**: core cannot tell which keys belong to which driver (drivers declare no option schema yet, §8), so a `use: { viewport }` without a platform reaches an `android` launch too. Keep driver keys out of a `use` that serves several platforms, or set its platform.
5. Registers the secrets in the merged options (§5), removes `platform` and `baseUrl`, and calls `driver.launch()` with the rest. Keys core does not know go to the driver unchanged; that is how Chromium's `executablePath`, `viewport`, `args` and so on are set.
6. A `PrismError` from the driver is rethrown with the same code, `reason`, details and `retryable`, its message prefixed with `Could not launch platform "web" (@prismtest/web): `, and the original as `cause`. Other errors pass through.

**Types.** Driver-specific options are typed as `Record<string, unknown>` by default, so any extra key is accepted while the core keys keep their types (`headless: 'no'` is a type error). A caller who wants the driver's own types names them: `launch<ChromiumLaunchOptions>({ … })`. A typed map from platform name to options (declaration merging) was left out: it needs every driver package to augment core's types, and the name-to-driver mapping is only known at run time.

**`signal`.** Cancels the launch and becomes the default `signal` of every action and `navigate`/`screenshot` call of the app; an action's own `signal` wins. The `app` fixture passes `testInfo.signal`, so a test timeout stops a hanging launch and any waiting action. `close()` ignores it, so teardown still runs after a timeout.

## 3. Driver registry

```ts
registerDriver('firefox', { packageName: '@acme/prism-firefox', exportName: 'firefox',
                            importModule: () => import('@acme/prism-firefox') });
registerDriver('web', myChromium); // a Driver object replaces a built-in name
```

- **Names** are lower case (`/^[a-z][a-z0-9-]*$/`). Built in: `web` and `chromium` → `@prismtest/web` export `chromium`; `android` → `@prismtest/android` export `android`. `web` means Chromium until Firefox (WEB-2) adds a browser choice; that will likely become `use: { platform: 'web', browser: 'firefox' }`, kept out of this task.
- **Sources** are a `Driver` object or a `DriverPackage`. A package is imported on first `resolveDriver()`, once; concurrent first calls share the import. A failed import is not cached, so installing the package or registering a driver fixes it without a restart.
- **No circular dependencies.** Core imports no driver package statically. Its default `importModule` is `import(packageName)` from core's own location, which works where the package manager hoists drivers next to core (npm, Yarn classic) but not under pnpm, where core cannot see packages it does not depend on. `prismtest`, which depends on `@prismtest/web` and `@prismtest/android`, re-registers the three names with its own `() => import('@prismtest/web')` when it is imported (a side effect of importing `prismtest`; the driver packages still load only on first launch). Test files import `prismtest`, so the runner's workers get working registrations. It does so with the internal `replaceBuiltinDriver`, which replaces a name only while it still holds core's built-in entry: ES modules evaluate imports in order, so in `import './my-driver.js'; import { test } from 'prismtest';` the plugin's `registerDriver('web', …)` runs first, and `prismtest` must not overwrite it. Optional peer dependencies of core on the drivers were rejected: the drivers depend on core, so the workspace graph would become cyclic.
- **Errors.** Unknown name: `invalid-request`, `No driver is registered for platform "chrome". Did you mean "chromium"? Known platforms: android, chromium, web. A plugin adds one with registerDriver("chrome", driver).` Missing package: `unsupported`, naming the package, the install command, and the `prismtest`/`registerDriver` alternatives. A package without the export: `unsupported`, `@prismtest/android does not export a driver named "android", so platform "android" cannot be launched yet. …`. That is today's state of `@prismtest/android`: its host driver on the P0-03 interface has no roadmap task yet (see §8).
- `registerDriver` returns a function that restores the previous registration; it does nothing if a later registration replaced this one.
- The registry is per process (module state, like the auto-wait defaults). A registration made by one test file stays for later files in the same worker.

## 4. The `app` fixture

- Built into core's default `test` (so `prismtest`'s `test` has it): `TestType<BuiltinFixtures, object>`. Test-scoped: every test that destructures `app` gets a fresh session, and the fixture calls `app.close()` in teardown, also when the test failed. Reusing one browser per worker and opening a new page per test is a follow-up.
- Tests that do not name `app` start nothing. A **rest element** (`({ ...all })`) does not set it up either: built-in fixtures are marked `byNameOnly`, so a rest element never launches a browser by accident (runner.md §3 is amended).
- A setup failure (no platform, missing driver, browser that cannot start) fails the test with the `launch()` error, through the runner's usual fixture-error path.
- `test.extend({ app: … })` replaces it, as for any fixture.

## 5. Config: `use`

`PrismConfig.use` and `RunConfig.use` take a `LaunchConfig`: `LaunchOptions` without `signal`, plus driver options. The runner checks it (`runTests` rejects with `invalid-request`; `prism test` exits 2 with `Invalid prism.config.ts: use.headless must be true or false, but got "yes". For example: headless: true.`), sends it to each worker in `WorkerConfig.use`, and the worker calls `setLaunchDefaults(use)`.

Checks: `platform`, `device` non-empty strings; `baseUrl` an absolute `http:`, `https:` or `file:` URL (`localhost:3000` parses as a URL with the scheme `localhost:`, so parsing alone is not enough; the error suggests `'http://localhost:3000'`, and shows the value through `maskUrl` with any `user:password@` masked); `headless` boolean; `timeoutMs` milliseconds; `app` with a non-empty `id`, optional `activity`, `args` (strings) and `env` (string values); no `signal`. Every other value must be **plain data** (strings, finite numbers, booleans, `null`, arrays, plain objects), because the config crosses a process boundary to the workers; a function gets `use.onPage must be plain data … Pass options that need code to launch() in a fixture instead.` Driver option names are not checked: drivers do not declare them yet, so a typo in one (`executablepath`) is silently ignored. A driver option schema is a follow-up.

**Reports and secrets.** `use` itself is not written to reports. Its values can still reach one through free text: an error message, a URL the browser was sent to, a test's own output. The runner (host and workers) and `launch()` therefore register these as secrets, masked as `***` wherever reports mask secrets: the user name and password of `baseUrl` (raw and percent-decoded), and the `app.env` values whose name looks secret by the rule `maskUrl` uses for query parameters (contains `token`, `key`, `secret`, `pass`, `auth`, `sess`, …: `API_TOKEN`, `DB_PASSWORD`). **Other `app.env` values are not masked**: registering every value would mask words such as `true` or a URL in every report. Mark them with the config's `secrets` or `registerSecret()`.

**`use.api`** (P0-25) configures the `api` fixture of `@prismtest/api` (api-testing.md §5). Core only checks that it is a plain-data object, and `launch()` never passes it to the driver.

**Name.** The PRD does not name this key. `use` follows Playwright, which most users will know, and leaves room for non-launch defaults later (for example the API base URL). The alternative was `launch: { … }`, which mirrors the function but reads oddly once non-launch keys arrive.

## 6. `App`

Every action wraps `act()` (auto-wait.md) with the action as data, so traces can record it later:

| Method | `act` action |
| --- | --- |
| `tap`, `doubleTap`, `hover` | `{ kind }` |
| `longPress(l, { durationMs })` | `{ kind: 'longPress', durationMs }` |
| `type(l, text, { secret })` | `{ kind: 'type', text, secret }` (driver default mode: append) |
| `type(text, { secret })` | the same into the focused element (`act(session, undefined, …)`) |
| `fill(l, text, { secret })` | `{ kind: 'type', text, mode: 'replace', secret }` |
| `clear`, `setValue(l, value)` | `{ kind: 'clear' }`, `{ kind: 'setValue', value }` |

Options are `act`'s `timeoutMs` (auto-wait budget, default `actionTimeoutMs`) and `signal`. `find(locator)` returns the `BoundLocator` `{ session, locator }` that `expect()` already accepts, so the PRD sketch `expect(app.find(by.text(id))).toBeVisible()` works unchanged. `navigate(url)` resolves a relative URL against `baseUrl` (an error says to set one when it is missing; a `baseUrl` given straight to `createApp()` that cannot resolve it is an `invalid-request` too, not a raw `TypeError`; both messages mask the URLs) and rejects with `unsupported` on a session without `navigate`. `screenshot()` and `close()` call the session. `signInWith(session, { navigate? })` (P0-25b, API-8, the PRD sketch's `app.signInWith(api.session)`) sets the session's cookies through the driver's optional `setCookies` (driver-interface.md §4, Cookies), then opens `navigate` (relative to `baseUrl`), by default `baseUrl` itself when one is set and the driver navigates, so the page loads signed in; `navigate: false` opens nothing. It takes any `{ cookies }` or a cookie array, so core does not depend on `@prismtest/api`. A session without cookies is `invalid-request` (an API that signs in with a bearer token has no cookie session to share), and so is a cookie the browser would not store (`setCookies` is all or nothing, so no cookie is set and the page is not opened signed out). A driver without `setCookies` is `unsupported`, and so is an explicit `navigate` URL on a driver that cannot navigate; both, and a relative `navigate` without `baseUrl`, fail before any cookie is set. `timeoutMs` and `signal` apply to each driver call separately. `session` is exposed for driver features `App` does not wrap yet (`swipe`, `scroll`, `pressKey`, `back`, …); they get `App` methods as their auto-wait support lands.

## 7. Testing

- Unit (`launch.test.ts`, fake drivers and the auto-wait fake session): registry (built-ins, replace and restore, lazy import once, missing package and missing export errors, retry after a failed import, unknown name with suggestion), option checks and messages, plain-data rule, merging and the different-driver rule, `launch()` errors and option pass-through, every `App` method's `act` call, focused-element typing, auto-wait timing with fake timers (waits 50 ms for an element that appears; fails at the timeout), the launch signal and an action's own signal, `navigate` URL resolution and errors.
- Runner (`execute.test.ts`): a fresh app per test with the test's signal, closed after passing and failing tests, never set up through a rest element, a specific message for reading `app` from a parameter object, a clear failure without a platform, replaceable with `test.extend`. `run.test.ts`: `use.baseUrl` credentials and secret-named `use.app.env` values masked in a test's output and errors. `run.test.ts` and `config.test.ts`: invalid `use` values. `prismtest/src/drivers.test.ts`: a plugin's `web` driver registered before `prismtest` is imported stays.
- End to end (`prismtest/src/cli.test.ts`): `prism test` on a project whose `prism.config.ts` sets `use: { platform: 'web', headless: true, baseUrl }` runs specs against real Chromium with two workers: fill, tap and `expect(app.find(…)).toHaveText` through the `app` fixture; `screenshot()`; a direct `launch()` that inherits the config and overrides `viewport`; and a failing `toBeVisible` reported in the list output. The last test of each spec file checks, in the worker before it exits (the web driver's exit hook would clean up anyway), that the browser process of every earlier test is gone (`process.kill(pid, 0)`) and its temporary profile directory removed, after the passing tests in one file and the failing test in the other; both come from the Chromium session's `browserProcess`. It follows the web integration rule: skipped without a browser, failing in CI or with `PRISM_REQUIRE_BROWSER=1`. The `@prismtest/web` sources use parameter properties, which Node's strip-only type support rejects, so the test's load hook compiles those files with TypeScript's `transpileModule` (as `pnpm build` would) instead of passing a Node flag: `--experimental-transform-types` was removed in Node 26.

## 8. Out of scope and follow-ups

- iOS, cloud devices, Firefox (registered when their drivers exist).
- An Android host driver on the P0-03 interface (`@prismtest/android` export `android`): needed before `platform: 'android'` works; no roadmap task yet.
- Browser reuse per worker (worker-scoped browser, page per test); tracing and failure screenshots in reports.
- Driver option schemas, so `use` can reject unknown driver keys.
- `App` methods for the remaining `DriverSession` actions; `app.scrollTo` (auto-wait.md D5).
