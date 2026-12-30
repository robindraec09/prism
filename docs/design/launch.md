# Design note: `launch()`, `App` and the driver registry in `@prismtest/core`

| | |
| --- | --- |
| Task | P0-18; driver option schemas P0-28 (§9) |
| Requirements | CORE-1 (unified session API from one config), RUN-6 (plugin API: drivers) |
| Status | Draft, for review |
| Code | `packages/core/src/launch/*.ts` (schemas: `schema.ts`); `use` in `packages/core/src/runner` and `packages/prismtest/src/config.ts`; bundled drivers in `packages/prismtest/src/drivers.ts` |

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
| `Driver.options`, `DriverOptionsSchema`, `DriverOptionsSchemaFor`, `DriverOptionType`, `DriverOptionSpec`, `checkDriverOptions`, `CheckDriverOptionsSettings`, `SHARED_LAUNCH_OPTIONS` | core only | Driver option schemas (§9) |

`prismtest` re-exports only `launch` and the `App`, `LaunchOptions` and `LaunchConfig` types (cli.md §1); the two option types are there so users can type a helper that calls `launch()` or a shared `use` object. The registry stays in core for plugin authors.

## 2. `launch(options)`

```ts
interface LaunchOptions extends DriverLaunchOptions { // app, device, headless, timeoutMs, signal
  platform?: string;  // registered name: 'web', 'chromium', 'firefox', 'android', or a plugin's
  baseUrl?: string;   // web: base of relative URLs in app.navigate()
}
launch<TDriverOptions extends object = Record<string, unknown>>(
  options?: LaunchOptions & TDriverOptions,
): Promise<App>;
```

1. Checks the call's options (`invalid-request` naming the option, the value and an example).
2. The platform is the call's, else the defaults'. None is an error that shows both ways to set one and lists the registered names.
3. Resolves the driver (§3).
4. Merges the call's options over the **launch defaults** (the config's `use` in a worker), key by key: a key in the call wins; `undefined` in the call does not erase a default; `app` is replaced as a whole, not merged. When the call names a platform whose driver differs from the driver of the defaults' platform (`android` while `use` says `web`), the defaults are dropped entirely, because their driver-specific options (`executablePath`, …) would not fit. "Same driver" compares the **resolved** driver objects, so two names a plugin registered with one driver object share defaults (`registerDriver('web', chromium)` while `chromium` still points at the package). Comparing registrations instead would call those different. To compare, `launch()` also resolves the defaults' platform, which may import its package; a defaults platform that cannot be resolved counts as a different driver. **A `use` without a platform applies to every launch.** When the launched driver declares an options schema, its keys that this driver does not declare are left out of the launch, unless they look like a typo (§9.3); for a driver without a schema every key reaches it, so a `use: { viewport }` without a platform reaches such a driver's launch too.
5. Checks the driver-specific keys of the call and of the defaults it keeps against the driver's options schema, if it declares one (§9), before the driver starts.
6. Registers the secrets in the merged options (§5), removes `platform`, `baseUrl` and `api`, and calls `driver.launch()` with the rest. Keys core does not know go to the driver unchanged; that is how Chromium's `executablePath`, `viewport`, `args` and so on are set.
7. A `PrismError` from the driver is rethrown with the same code, `reason`, details and `retryable`, its message prefixed with `Could not launch platform "web" (@prismtest/web): `, and the original as `cause`. Other errors pass through.

**Types.** Driver-specific options are typed as `Record<string, unknown>` by default, so any extra key is accepted while the core keys keep their types (`headless: 'no'` is a type error). A caller who wants the driver's own types names them: `launch<ChromiumLaunchOptions>({ … })`. A typed map from platform name to options (declaration merging) was left out: it needs every driver package to augment core's types, and the name-to-driver mapping is only known at run time.

**`signal`.** Cancels the launch and becomes the default `signal` of every action and `navigate`/`screenshot` call of the app; an action's own `signal` wins. The `app` fixture passes `testInfo.signal`, so a test timeout stops a hanging launch and any waiting action. `close()` ignores it, so teardown still runs after a timeout.

## 3. Driver registry

```ts
registerDriver('firefox', { packageName: '@acme/prism-firefox', exportName: 'firefox',
                            importModule: () => import('@acme/prism-firefox') });
registerDriver('web', myChromium); // a Driver object replaces a built-in name
```

- **Names** are lower case (`/^[a-z][a-z0-9-]*$/`). Built in: `web` → `@prismtest/web` export `web`, `chromium` → export `chromium`, `firefox` → export `firefox` (P1-21); `android` → `@prismtest/android` export `android`. The `web` driver launches Chromium, or Firefox with its `browser` option: `use: { platform: 'web', browser: 'firefox' }` (WEB-2). It declares both browsers' options and refuses, with `invalid-request`, an option the chosen browser does not have (Chromium's `noSandbox`, Firefox's `prefs`). Since P1-21 `web` and `chromium` are different driver objects, so a `launch({ platform: 'chromium' })` call no longer inherits a config whose `use.platform` is `web` (item 4 of §2: a call that names another driver drops the defaults).
- **Sources** are a `Driver` object or a `DriverPackage`. A package is imported on first `resolveDriver()`, once; concurrent first calls share the import. A failed import is not cached, so installing the package or registering a driver fixes it without a restart.
- **No circular dependencies.** Core imports no driver package statically. Its default `importModule` is `import(packageName)` from core's own location, which works where the package manager hoists drivers next to core (npm, Yarn classic) but not under pnpm, where core cannot see packages it does not depend on. `prismtest`, which depends on `@prismtest/web` and `@prismtest/android`, re-registers the four names with its own `() => import('@prismtest/web')` when it is imported (a side effect of importing `prismtest`; the driver packages still load only on first launch). Test files import `prismtest`, so the runner's workers get working registrations. It does so with the internal `replaceBuiltinDriver`, which replaces a name only while it still holds core's built-in entry: ES modules evaluate imports in order, so in `import './my-driver.js'; import { test } from 'prismtest';` the plugin's `registerDriver('web', …)` runs first, and `prismtest` must not overwrite it. Optional peer dependencies of core on the drivers were rejected: the drivers depend on core, so the workspace graph would become cyclic.
- **Errors.** Unknown name: `invalid-request`, `No driver is registered for platform "chrome". Did you mean "chromium"? Known platforms: android, chromium, firefox, web. A plugin adds one with registerDriver("chrome", driver).` Missing package: `unsupported`, naming the package, the install command, and the `prismtest`/`registerDriver` alternatives. A package without the export: `unsupported`, `@prismtest/android does not export a driver named "android", so platform "android" cannot be launched yet. …`. That is today's state of `@prismtest/android`: its host driver on the P0-03 interface has no roadmap task yet (see §8).
- `registerDriver` returns a function that restores the previous registration; it does nothing if a later registration replaced this one.
- The registry is per process (module state, like the auto-wait defaults). A registration made by one test file stays for later files in the same worker.

## 4. The `app` fixture

- Built into core's default `test` (so `prismtest`'s `test` has it): `TestType<BuiltinFixtures, object>`. Test-scoped: every test that destructures `app` gets a fresh session, and the fixture calls `app.close()` in teardown, also when the test failed. Reusing one browser per worker and opening a new page per test is a follow-up.
- Tests that do not name `app` start nothing. A **rest element** (`({ ...all })`) does not set it up either: built-in fixtures are marked `byNameOnly`, so a rest element never launches a browser by accident (runner.md §3 is amended).
- A setup failure (no platform, missing driver, browser that cannot start) fails the test with the `launch()` error, through the runner's usual fixture-error path.
- `test.extend({ app: … })` replaces it, as for any fixture.

## 5. Config: `use`

`PrismConfig.use` and `RunConfig.use` take a `LaunchConfig`: `LaunchOptions` without `signal`, plus driver options. The runner checks it (`runTests` rejects with `invalid-request`; `prism test` exits 2 with `Invalid prism.config.ts: use.headless must be true or false, but got "yes". For example: headless: true.`), sends it to each worker in `WorkerConfig.use`, and the worker calls `setLaunchDefaults(use)`.

Checks: `platform`, `device` non-empty strings; `baseUrl` an absolute `http:`, `https:` or `file:` URL (`localhost:3000` parses as a URL with the scheme `localhost:`, so parsing alone is not enough; the error suggests `'http://localhost:3000'`, and shows the value through `maskUrl` with any `user:password@` masked); `headless` boolean; `timeoutMs` milliseconds; `app` with a non-empty `id`, optional `activity`, `args` (strings) and `env` (string values), and no key that is a near miss of those four (`use.app.actvity is not a key of app. Did you mean "activity"? Keys of app: id, activity, args, env, and the ones the driver adds. …`, by the typo rule of §9.3; checked before the values so `{ ID: 'x' }` gets "did you mean id"; `undefined` values are ignored as elsewhere). Other keys of `app` belong to the driver (`app: { id, path: './Shop.app' }` for an iOS driver) and are checked by `launch()` against its schema (§9.1), or passed through for a driver without one; no `signal`. Every other value must be **plain data** (strings, finite numbers, booleans, `null`, arrays, plain objects), because the config crosses a process boundary to the workers; a function gets `use.onPage must be plain data … Pass options that need code to launch() in a fixture instead.` Driver option names and types are checked against the platform driver's schema (§9): by `runTests` in the host when it can resolve the platform there (`prism test` exits 2 with `prism: use.executablepath is not an option of platform "web" (@prismtest/web). Did you mean "executablePath"? …`), and by `launch()` in the worker in any case. `defineConfig` and the synchronous config check cannot do it: they run before any driver is loaded.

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
- Option schemas (§9): `schema.test.ts` (types, nested objects, enums, required keys, messages without values, lenient mode, invalid schemas), `launch.test.ts` (fake drivers with a schema: call and defaults typos before the driver starts, dropped defaults not checked, a `use` without a platform), `run.test.ts` (host check, unresolvable platform skipped), `web/src/driver-options.test.ts` (Chromium declaration in step with `ChromiumLaunchOptions`), and `cli.test.ts` end to end (`prism test` exits 2 on `use: { platform: 'web', headles: true }` before any worker starts).
- End to end (`prismtest/src/cli.test.ts`): `prism test` on a project whose `prism.config.ts` sets `use: { platform: 'web', headless: true, baseUrl }` runs specs against real Chromium with two workers: fill, tap and `expect(app.find(…)).toHaveText` through the `app` fixture; `screenshot()`; a direct `launch()` that inherits the config and overrides `viewport`; and a failing `toBeVisible` reported in the list output. The last test of each spec file checks, in the worker before it exits (the web driver's exit hook would clean up anyway), that the browser process of every earlier test is gone (`process.kill(pid, 0)`) and its temporary profile directory removed, after the passing tests in one file and the failing test in the other; both come from the Chromium session's `browserProcess`. It follows the web integration rule: skipped without a browser, failing in CI or with `PRISM_REQUIRE_BROWSER=1`. The `@prismtest/web` sources use parameter properties, which Node's strip-only type support rejects, so the test's load hook compiles those files with TypeScript's `transpileModule` (as `pnpm build` would) instead of passing a Node flag: `--experimental-transform-types` was removed in Node 26.

## 8. Out of scope and follow-ups

- iOS, cloud devices, Firefox (registered when their drivers exist).
- An Android host driver on the P0-03 interface (`@prismtest/android` export `android`): needed before `platform: 'android'` works; no roadmap task yet.
- Browser reuse per worker (worker-scoped browser, page per test); tracing and failure screenshots in reports.
- `App` methods for the remaining `DriverSession` actions; `app.scrollTo` (auto-wait.md D5).

## 9. Driver option schemas (P0-28)

From the P0-18 review: a typo in `use` (`headles`, `executablepath`) used to be passed to the driver and ignored. Drivers now say which options they take, and core rejects the rest.

### 9.1 Declaring options

`Driver` gets one optional field, `options?: DriverOptionsSchema` (the only change to `packages/core/src/driver`). A schema is plain data, so it costs nothing to load and needs no validation library:

```ts
import type { Driver } from '@prismtest/core';

export const firefox: Driver<FirefoxOptions> = {
  name: '@acme/prism-firefox',
  platforms: ['web'],
  options: {
    executablePath: { type: 'string', example: "executablePath: '/usr/bin/firefox'" },
    args: 'string[]',
    prefs: 'any',
    colorScheme: { enum: ['light', 'dark'] },
    viewport: {
      type: { object: { width: { type: 'integer', required: true }, height: { type: 'integer', required: true } } },
      nullable: true,
    },
  },
  launch: launchFirefox,
};
```

Types: `'string'`, `'number'` (finite), `'integer'`, `'boolean'`, `'string[]'`, `'string-record'` (object of strings, for `env`), `'any'`, `{ enum: [...] }`, `{ object: schema }` (nested keys checked the same way). A `{ type, nullable?, required?, example? }` spec adds `null`, required nested keys and the example errors show. No ranges, unions or patterns: the driver still checks semantics (a missing browser, a negative viewport); the schema is about names and shapes.

The **shared options** (`SHARED_LAUNCH_OPTIONS`: `platform`, `baseUrl`, `app`, `device`, `headless`, `timeoutMs`, `signal`, `api`) are checked by `checkLaunchOptions` for every driver and are always allowed. A schema must not declare them, except `app` (below): `registerDriver` (for a driver object) and the first `resolveDriver` (for a package) reject a schema with a shared name, an unknown type, an empty enum, a spec with a key other than `type`, `nullable`, `required`, `example` (or one of the wrong type), or a type that mixes `enum` and `object`, naming the driver, so a plugin author finds out at once. A driver that only takes some shared options (Chromium and `app`) still rejects the rest at launch, as today.

**Keys of `app`.** Core's keys (`AppSpec`: `id`, `activity`, `args`, `env`) are checked by `checkLaunchOptions` for every driver, in `use` (the host's config check, `setLaunchDefaults` in each worker) and in `launch()` options. Before the driver is known, core rejects only **near misses** of them, by the typo rule of §9.3 (`actvity`, `ID`, `envs`, `argz`: "did you mean"), so such a typo never reaches a driver, with or without a schema. Any other key is the driver's: an iOS driver may take `app: { id, path: './Shop.app' }`. Then:

- **A driver without a schema** gets every other key of `app` unchecked, as before P0-28; validating them is its job.
- **A driver with a schema** declares the keys it adds as `app: { object: { path: 'string', launchArgs: 'string[]' } }` (or a spec with that type and an `example`). `launch()` type-checks them like nested options, and rejects any other key strictly (`launch() options.app.pth is not a key of app for platform "ios" (@acme/ios). Did you mean "path"? Keys of app: id, activity, args, env; @acme/ios adds path, launchArgs.`). A schema without an `app` entry adds none, so it rejects every key of `app` besides core's. In lenient mode (§9.3) an unknown `app` key is left out of the launch (the driver gets a copy of `app` without it), unless it is a near miss of core's or the driver's `app` keys; the host check (§9.4) keeps it for `launch()`. A key another loaded driver adds to `app` is never a near miss (`declaredOptionNames()` lists it as `app.<key>`).
- The `app` entry must be an `{ object: {...} }` type, not nullable; its keys must not be core's, must not be near misses of core's (core would reject them before the driver is known), and must not be `required` (keys of `app` are optional; the driver checks what it needs). `registerDriver` and the first resolve reject a schema that breaks this, like any invalid schema.
- **Types.** `AppSpec` has only core's keys. A driver that adds some types them in its own options type (`Driver<{ app?: AppSpec & { path?: string } }>`), and callers pass that type to `launch<…>()`. `DriverOptionsSchemaFor<T>` (exported) is a schema type with exactly the keys of a driver's own options type `T` (shared ones left out) plus an optional `app` entry: an option added to `T` but not declared, or declared but not in `T`, is a type error.

**Optional.** **Frozen.** Core checks a schema once per process and then freezes it, deeply (`Object.freeze` on the schema and every object and array in it, also when the author already froze the top level, which freezes only that level), so a schema changed after its first check cannot skip validation; a driver that needs other options builds a new schema. An invalid schema is not frozen.

A driver without `options` accepts every key, as before; third-party drivers keep working unchanged and opt in when they are ready. **Breaking for two cases:** (1) a third-party `Driver` object that already had an unrelated `options` property (not a `DriverOptionsSchema`) is now rejected by `registerDriver` (and `replaceBuiltinDriver`), or at its package's first resolve, with the "declares invalid launch options" error; rename that property. (2) A key of `app` that is a near miss of core's `id`, `activity`, `args` or `env` (`ids`, `envs`, `arg`, `Env`) used to reach every driver and is now an `invalid-request` for every driver, with or without a schema; a third-party driver that took such a key renames it. Other keys of `app` reach a driver without a schema as before. Keeping it on the `Driver` (not on the registration) means the package that implements the options declares them, and a lazily imported driver brings its schema with it. The Chromium driver declares its eight options in `packages/web/src/driver.ts`, typed as a mapped type over `keyof ChromiumLaunchOptions`, so an option added to the interface but not to the schema is a type error. The mapped type keeps the keys in step, not the value types: those are kept right by hand.

### 9.2 Checks and messages

`checkDriverOptions(options, driver, { name, platform, context, source })` (exported for drivers launched directly) checks each key that is not shared. `name` names the options in errors (default `options`), `platform` the name the driver was resolved from, `context` (`'config'` or `'launch'`) picks the shared options messages list and suggest, and `source` is appended to errors. The runner's own settings, `lenient`, `keepUnknown` and `declaredElsewhere` (§9.3, §9.4), are not part of the exported `CheckDriverOptionsSettings`: `launch()` and `runTests` use an internal `checkDriverOptionsWith(options, driver, { …settings, lenient, keepUnknown, declaredElsewhere })`, and the exported function ignores those keys if a JavaScript caller passes them, so it is always strict.

- Unknown key → `invalid-request`, details `{ param, option, driver, platform }`: `launch() options.headles is not an option of platform "web" (@prismtest/web). Did you mean "headless"? Options of @prismtest/web: executablePath, args, viewport, …; options of every platform: app, baseUrl, device, headless, platform, signal, timeoutMs.` The list of shared options, and the suggestions, leave out the ones that are not valid where the key was written: `signal` for `use`, `api` for `launch()` options. The suggestion uses the registry's rule (edit distance ≤ 2 without case, or the same first four letters, ties to the longest common prefix; now one helper, `closestName`, for platform and option names) over the driver's and the shared names.
- Unknown key of `app` (driver with a schema, §9.1) → `invalid-request`, details `{ param, option: 'app.<key>', driver, platform }`, with core's and the driver's `app` keys.
- Wrong type → `use.viewport.width must be a whole number, but got a string. For example: viewport: { width: 1280, height: 720 }.` Nested unknown keys get their own "did you mean", missing required nested keys say so.
- **Values are never shown**, only their kind (`a string`, `an array with an item that is not a string`; for a `string-record`, the key: `use.env.N must be a string, but got a whole number`): driver options carry paths, environment variables and tokens, and the secret registry only knows the ones §5 registers. Keys are shown; they are names chosen by the driver or typed by the user.
- **Order of an unknown-key message:** the key and the driver, the did-you-mean, the options lists, then (lenient mode only) why the key is not left out, then the `source` sentence last, because it is the longest and the least actionable. Errors about defaults end with `It comes from the launch defaults: use in prism.config.ts, or setLaunchDefaults().`

### 9.3 Defaults without a platform

The P0-18 edge case: `use: { headless: true, viewport: {...} }` without a platform, then `launch({ platform: 'android' })`. Three choices for a key the launched driver does not declare:

| Choice | Typo `headles` | Another driver's key (`viewport` on android) |
| --- | --- | --- |
| Reject | Caught | Breaks a valid config: a `use` shared by several platforms could only hold shared keys, and naming a platform drops the whole `use` for the others (§2 step 4) |
| Warn | Printed per launch, in every worker | Noise for a valid config |
| Drop silently | Lost again: the bug this task fixes | Fine |

**Decision: drop, except likely typos.** Such a key is left out of this launch (it is meant for another driver), unless it looks like a typo; then it is rejected (`use.headles is not an option of platform "web" (@prismtest/web). Did you mean "headless"? Options of @prismtest/web: …; options of every platform: …. Launch defaults without a platform may hold options of other drivers, which this launch leaves out, but this key looks like a typo, so it is not left out. Fix it, or name the platform in the defaults. It comes from the launch defaults: …`). With `PRISM_DEBUG=1`, each left-out key is traced to stderr (`prism: use.avd is left out of this launch: @prismtest/web does not declare it, …`), key only, never the value; nothing is printed by default.

**The typo rule** (lenient mode only), applied in order:

1. **A key that a known driver declares is never a typo.** Known means registered as a driver object, or a package already loaded in this process (`declaredOptionNames()` in the registry; keys a schema adds to `app` are listed as `app.<key>` and apply to keys of `app`). With Android's driver loaded, its `viewPort` (if it had one) is not taken for a typo of Chromium's `viewport`.
2. **Compared only with** the launched driver's declared options and four shared options: `baseUrl`, `headless`, `platform`, `timeoutMs`. The short shared names `api`, `app`, `device` and `signal` are left out: other drivers' `apk`, `apps`, `deviceId` sit next to them without being typos of them, and a typo of them is rare compared with a real option of another driver.
3. **Threshold scales with length**, comparing without case: a key is a typo when it equals a candidate except for case, or is within edit distance **1** of it when the longer of the two has at most 6 letters, or within **2** when it is longer. The prefix rule is off. Ties go to the longest common prefix.

| Key in a shared `use`, launch on `web` (Chromium) | Result | Why |
| --- | --- | --- |
| `headles`, `hedless` | rejected, "did you mean headless" | 1 edit, 8 letters |
| `viewprot` | rejected, "viewport" | 2 edits (a swap), 8 letters |
| `baseURL`, `baseurl`, `timeoutMS` | rejected | same but for case |
| `timeout` | rejected, "timeoutMs" | 2 edits, 9 letters |
| `arg` | rejected, "args" | 1 edit, 4 letters |
| `avd`, `apk`, `abi`, `adb`, `udid` | left out | 3 or more edits from `args`, `env`; not compared with `api`/`app` |
| `apps`, `arch` | left out | 2 edits from `args`, but only 4 letters: limit 1 |
| `deviceId`, `appId` | left out | `device` and `app` are not candidates |

Why this rule: the edit-distance-2 rule over every declared and shared name (the first version) rejected realistic option names of other drivers (`avd` → "did you mean api", `arch` → `args`), so one shared `use: { headless: true, avd: 'Pixel_7' }` broke every web launch. Two edits in a 3- or 4-letter name change most of it; in an 8-letter name they are one slip of the fingers. The cost: a two-edit slip in a short name (`agrs`, a swap, is two edits from `args`) is dropped, not reported, from a shared `use`; such a key is still caught when `use` names the platform or the key is passed to `launch()`, and `PRISM_DEBUG=1` shows it.

Keys this driver does declare are type-checked as usual, and the call's own keys are always strict (the registry's rule: edit distance ≤ 2 or the same first four letters, over the driver's and all shared names). When `use` names a platform, its keys are strict for launches on that driver, and dropped whole (not checked) for a launch on another driver (§2 step 4); the host check (§9.4) and the launches on the `use` platform report them. A false "typo" left (two drivers, one not loaded, whose option names differ by one or two letters) is fixed by naming the platform in `use` or passing the key to `launch()`. Since lenient mode depends on which drivers are loaded, **bundled drivers must not declare option names within one or two edits (by the threshold above) of another bundled driver's options** (including the keys they add to `app`; `prismtest`'s `drivers.test.ts` pins this): then a shared `use` behaves the same whether or not that other driver's package has been loaded yet.

### 9.4 Where the check runs

- **`launch()`**, after resolving the driver and before calling it (§2 step 5). This is the one place that always sees the right driver: in a worker, after the test files ran their `registerDriver` calls. The `app` fixture's setup fails with the error, like any launch error.
- **`runTests`** (host), after the synchronous checks, when `use.platform` resolves in the host: the run rejects with `invalid-request` before any worker starts (`prism test` exits 2) for a **near miss** of a declared or shared option (`headles`; the typo rule of §9.3: same candidates, same length-scaled threshold, keys another loaded driver declares excluded) and for a **wrong type** of an option the driver declares. Other unknown keys are **left to `launch()`** in the worker, unchecked and not dropped: the host only sees the drivers registered by `prism.config.ts` and the bundled ones, and a plugin registered in test files may replace the platform's driver with one that takes other options (a Firefox driver for `web` with `firefoxPrefs`). `launch()` then checks every key strictly against the driver that actually runs. Host errors give the did-you-mean and the options lists (without the lenient-mode explanation: the did-you-mean already says it is a typo) and end with `This was checked before any worker started, against the driver registered for "web" in the host process (@prismtest/web), before any test file was loaded. If a plugin registers "web" in test files only, register it in prism.config.ts too.` A platform that does not resolve in the host (an unknown platform: a plugin registered only in test files; `unsupported`: a driver package that is not installed) is skipped; `launch()` reports problems later. Any other resolve error, such as a lazily loaded driver with an invalid options schema, fails the run here too, instead of failing every test's `app` fixture in the workers. `prism test` registers the bundled drivers before calling `runTests`, so this works for a `prism.config.mjs` that does not import `prismtest`. Resolving imports the driver package in the host, but starts nothing.
- **Not** in `defineConfig`, `validateConfig` or `setLaunchDefaults`: they are synchronous and run before drivers are loaded.

Caveat: the host check uses the host's registration. Because it rejects only near misses and type errors, a plugin that replaces `web` in test files only is not broken by Chromium's schema for keys of its own. It is still checked against Chromium for keys that are near misses of Chromium's or shared options, and for the types of options both declare under the same name; the error says to register the plugin in `prism.config.ts` (the host imports the config), which makes the host check the right driver.

