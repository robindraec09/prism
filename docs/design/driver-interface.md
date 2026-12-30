# Design note: driver interface in `@prismtest/core`

| | |
| --- | --- |
| Task | P0-03; phase 1 members P1-01 (§4, "Phase 1 members") |
| Requirements | CORE-1 (types for CORE-2, CORE-3, CORE-4, CORE-5, CORE-9 used by later tasks); P1-01: CORE-4, CORE-8, CORE-9, HYB-1, HYB-3 |
| Protocol version | 1.1.0, revision 8 ([`protocol.md`](./protocol.md), [`protocol.schema.json`](./protocol.schema.json)) |
| Status | Draft, for review |
| Code | `packages/core/src/driver/*.ts`, exported from `packages/core/src/index.ts` |

## 1. What this is

The TypeScript contract every UI driver implements: web (CDP, BiDi), Android, iOS and cloud. Core builds the user-facing API (`by.*`, auto-wait, `expect`, `launch()`) on top of it. Tests never call it directly.

```ts
import type { Driver, DriverSession } from '@prismtest/core';

declare const driver: Driver<{ executablePath?: string }>;

const session: DriverSession = await driver.launch({ headless: true });
const snapshot = await session.tree({ settle: { maxWaitMs: 200, quietMs: 50 } });
await session.tap(
  { node: { snapshotId: snapshot.snapshotId, nodeId: 'n5' } },
  { checks: { visible: true, enabled: true, onScreen: true, unobscured: true, stableMs: 0 } },
);
const shot = await session.screenshot();
await session.close();
```

| File | Holds |
| --- | --- |
| `open-string.ts` | `OpenString<Known>` |
| `geometry.ts` | `Point`, `Rect`, `Insets`, `Rotation`, `Orientation`, `ScreenInfo` |
| `tree.ts` | Roles, platforms, context IDs, `UiNode`/`UiNodeBase`/`MatchedNode`, `UiSnapshot`, `Idle`, `Settle`, `NodeRef`, `NodeFingerprint`, `NodeMatch`, `Ancestor`, `FindResult` |
| `locator.ts` | Locator AST (`Locator`, `ResolvedLocator`, one type per kind), `TextMatch`, `LocatorFilter` |
| `actions.ts` | `CallOptions`, `Target`, `Checks`, `ActionOptions`, `ActionResult`, `ActedOn`, typing, swipe, scroll, drag, pinch, keys, hit test; P1-01: `SelectOption`, `SelectedOption`, `SelectResult`, `KeyboardState`, `HideKeyboardResult` |
| `screenshot.ts` | `ScreenshotOptions`, `Screenshot` |
| `cookies.ts` | `SessionCookie`, `CookieSameSite`, `CookieFilter`, `CookieMatcher`, `CookieCaller`, `compileCookieFilter`, `checkSessionCookie`, `isHostOnlyCookie`, `registerCookieSecrets` (P0-25b) |
| `errors.ts` | Error codes, `not-interactable` reasons, `PrismError`, `WireError`, `defaultRetryable` |
| `capabilities.ts` | Capability names |
| `driver.ts` | `Driver`, `DriverSession`, `DriverLaunchOptions`, `SessionInfo`, `DeviceInfo`, `AppSpec`, `TreeOptions`, `FindOptions`, `WaitForIdleOptions` |
| `lifecycle.ts` | P1-01: `AppLaunch`, `LaunchAppResult`, `InstalledApp`, `ResetAppOptions`, `KNOWN_APP_STATES`, `AppState` |
| `recording.ts` | P1-01: `RecordingOptions`, `Recording`, `KNOWN_VIDEO_FORMATS` |
| `contexts.ts` | P1-01: `WebViewDescriptor` (`onScreen` since protocol 1.1), `ContextInfo` (`NativeContextInfo` \| `WebContextInfo`), `UninspectableWebView`, `ContextList` |
| `events.ts` | P1-01: `DriverEventMap`, `DriverEvent`, `DriverEventName`, `DriverEventListener`, `KNOWN_DRIVER_EVENTS`, `KNOWN_CRASH_KINDS` |
| `members.ts` | P1-01: `OptionalSessionMember`, `OPTIONAL_SESSION_MEMBERS`, `requireSessionMember`, `unsupportedMember` |
| `wire.ts` | `PROTOCOL_VERSION`, `PROTOCOL_RANGE`, `negotiateProtocol` (P1-02), envelope types (`WireRequest`, `WireResponse`, `WireEvent`, frames), `hello`/`/version`/`/v1/health` bodies, `WireScreenshot`, `WireContextListResult` (P1-02) |

## 2. Rules the types follow

1. **Same names as the wire.** Node, snapshot, locator, target, checks, result and error fields have the protocol's names and meanings, so the Android and iOS host drivers can pass agent JSON through with no mapping, and the web driver produces the same shapes (protocol.md §4.5). Type names get a prefix only where the wire name would clash or be vague: `UiNode` (not `Node`, which clashes with the DOM), `UiSnapshot`, `ScreenInfo`, `NodeMatch`, `WireError`.
2. **Open strings for what core receives, closed unions for what core sends.** Node and snapshot roles, platforms, orientation, received image format, error codes, reasons, capabilities, type method and event source are `OpenString<Known…>`: autocompletion for the 1.0 values, but any string compiles, so code must handle values from newer peers (protocol.md §5.2 rule 3). Values core sends are closed, so a typo fails to compile; sending unknown values gives `invalid-request` anyway (§5.2 rule 2). That includes locator fields (`RoleLocator.role` is `KnownRole`, `NativeLocator.engine` is `KnownNativeEngine`) as well as `TypeMode`, `Direction`, `NamedKey`, `webContent`, screenshot `format` and regex `flags`. `Rotation` is a closed numeric set in the schema and stays closed. `ProtocolVersion` is `` `${bigint}.${bigint}` ``, so `'1.0'` fits and `'1.0.0'` does not; `toWireVersion()` converts `PROTOCOL_VERSION` (`1.1.0` since P1-02) to `1.1`. `PROTOCOL_RANGE` (`1.0` to `1.1`) is what a host sends in `hello`, and `negotiateProtocol(host, agent)` picks the version as §5.1 of protocol.md says, or throws `version-mismatch` naming both ranges.
3. **Known values are runtime constants.** `KNOWN_ROLES`, `KNOWN_PLATFORMS`, `KNOWN_ORIENTATIONS`, `KNOWN_IMAGE_FORMATS`, `KNOWN_EVENT_SOURCES`, `KNOWN_NATIVE_ENGINES`, `KNOWN_ERROR_CODES`, `NOT_INTERACTABLE_REASONS` (in §9.2 precedence order) and `KNOWN_CAPABILITIES` are `as const` arrays; the `Known…` types derive from them. A unit test compares every one of them that has a schema counterpart with the `Known…` enum in `protocol.schema.json` and checks the schema `$id` against `PROTOCOL_VERSION`. The §12.2 and §12.3 examples are embedded verbatim, typed, and compared with the JSON blocks in protocol.md. Since P1-02, `protocol-schema.test.ts` also validates every worked example of protocol.md §12 and every conformance fixture against the schema (JSON Schema 2020-12). So the TypeScript, the schema and the examples cannot drift silently. `KNOWN_CAPABILITIES` is also compared with the capability table of protocol.md §5.4.
4. **Readonly data.** Every field is `readonly` and every array `readonly T[]`. Snapshots and results are values; nothing in core mutates them.
5. **Members are readonly function properties, not methods.** `DriverSession` and `Driver` declare `readonly tap: (target: Target, options?: ActionOptions) => Promise<ActionResult>` rather than `tap(...)`. Under `strictFunctionTypes`, method parameters are checked bivariantly, so a driver could implement `tap(target: NodeTarget)` and still typecheck while failing at runtime on locator or point targets. Property signatures are checked contravariantly, and a type test proves a narrowed implementation is rejected.
6. **Exclusive shapes are types, not comments.** `Target` is node | locator | point with `?: never` on the others; `TextMatch` is text | regex; `PlatformLocator` needs at least one branch; `and`/`or` need at least one operand. These mirror the schema's `oneOf`/`anyOf`/`minItems`.
7. **Locators are data.** `Locator` is the full AST of protocol.md §3.1, including `platform` overrides at any depth. `ResolvedLocator` is the same AST with no `platform` node anywhere; it is the only locator type a driver receives, because core picks the branch by context (§3.2). `isResolvedLocator()` checks this at runtime.
8. **Errors carry codes.** Every driver method rejects with `PrismError`: `code` (open), `message` (what was tried, what was found, what to do next), `retryable`, `reason` (from the options, else lifted from `details.reason`), `details`, optional `cause`. `PrismError.fromWire()` keeps the agent's `retryable` flag; `toJSON()` writes `reason` into `details.reason`, so `fromWire(err.toJSON())` round-trips. `defaultRetryable(code, { reason, cmd })` encodes the §6.3 table for errors a host driver raises itself; `timeout` is retryable only for `STATELESS_COMMANDS` (`tree.get`, `element.find`, `element.hitTest`, `screen.screenshot`, `device.info`, `alert.get`, `keyboard.state`, `idle.wait`), which are exported so every driver shares one list. `isPrismError()` also accepts a `PrismError` from a second copy of the package (ESM + CommonJS, P0-16), where `instanceof` fails. **Host-only codes** (pending maintainer confirmation): `HOST_ERROR_CODES` lists codes core raises itself and that never travel on the wire, so they are not in `KNOWN_ERROR_CODES` or the schema; drivers never raise them. The first is `assertion-failed`, raised by the retrying `expect` (P0-05) as `PrismAssertionError` (`matcher`, `negated`, `expected`, `actual`); see protocol.md §6.3 and [`auto-wait.md`](./auto-wait.md).

## 3. Mapping to the wire protocol

| Host side (`DriverSession`) | Wire (agent drivers) | Differences |
| --- | --- | --- |
| `Driver.launch(options)` | `GET /version`, `hello`, `session.start`, `device.info` | One call. Agent start, port forwarding, token and version negotiation are the driver's job. `options.app` is `session.start.app`. Driver-specific options come through `Driver<TOptions>`, and their names and types are declared in `Driver.options` (a `DriverOptionsSchema`), which `launch()` checks before calling the driver; see [launch.md §9](./launch.md#9-driver-option-schemas-p0-28) |
| `session.info: SessionInfo` | `hello` result + `session.start` result + `device.info` | `device.serial` / `udid` filled by the host (§7.1); `protocol` is the selected `MAJOR.MINOR`. Web drivers fill `DeviceInfo` without an agent: `platform: 'web'`, `osVersion` = host OS and version, `model` = emulated device descriptor or `desktop`, `emulator: false`, `screen` = viewport (CSS px, `scale` = `devicePixelRatio`), and `browser: { name, version }` |
| `session.capabilities: ReadonlySet<Capability>` | `hello.capabilities[]` | A set, for `has()`. Web drivers advertise the capabilities that apply to them |
| `tree(options)` → `UiSnapshot` | `tree.get` → `Snapshot` | `delivery` and `since` are not exposed: the driver may fetch large trees as artifacts and apply diffs (phase 3), but always returns a full snapshot |
| `find?(locator, options)` → `FindResult` | `element.find` | Required for `css` and web `xpath` in every `web:*` context the driver exposes, hybrid ones included; otherwise optional (§4). No match rejects with `element-not-found`, as on the wire |
| `tap(target, options)` → `ActionResult` | `action.tap` | `offset`, `checks`, `settle` are the wire params. `match` (`ActionMatch`) always has `ancestors` (§10.1) |
| `type?(target \| undefined, text, options)` → `TypeResult` | `action.type` | `undefined` target = focused element; `method` reported |
| `doubleTap?` | `action.doubleTap` | Same params as `tap` (`ActionOptions`, with `offset`) |
| `longPress?`, `clear?`, `setValue?` | `action.longPress`, `action.clear`, `action.setValue` | `ElementActionOptions`: `checks` and `settle`, no `offset`; protocol §7.1 defines `offset` for tap and double tap only (P0-02a) |
| `hover?(target, options)` | — | Web only (CDP `Input.dispatchMouseEvent` move, BiDi `input.performActions` pointer move); no agent command. Same `ActionOptions` and one-shot checks as `tap` |
| `swipe?(target \| undefined, options)` | `action.swipe` | A point target is the wire `from` |
| `scroll?`, `scrollIntoView?`, `drag?`, `pinch?`, `pressKey?`, `back?`, `home?`, `hitTest?` | `action.scroll`, `element.scrollIntoView`, `action.drag`, `action.pinch`, `action.pressKey`, `action.back`, `action.home`, `element.hitTest` | Same params. `back?` on web goes back in history |
| `waitForIdle?(options)` → `Idle` | `idle.wait` | |
| `screenshot(options)` → `Screenshot` | `screen.screenshot` → `Screenshot` (wire) | `data` is decoded bytes (`Uint8Array`), never base64 or an artifact ID; `WireScreenshot` is the wire form |
| `navigate?(url)` | — | Web only (CDP `Page.navigate`, BiDi `browsingContext.navigate`); no agent command |
| `getCookies?(filter)`, `setCookies?(cookies)`, `clearCookies?(filter)` | — | Web contexts only (CDP `Storage.getCookies`/`setCookies`/`clearCookies`, BiDi `storage.*` later); never an agent command. Hybrid WebView cookies are the host-executed `cookies.get`, `cookies.set`, `cookies.clear` of protocol 1.1, run by the web backend attached to the WebView (protocol.md §4.5.2, §7.5, decision D9; Android in P1-40, iOS in phase 2) |
| `installApp?`, `uninstallApp?`, `clearAppData?`, `resetApp?` | — | Host tools (`adb install -r`, `adb uninstall`, `pm clear`; `simctl install` / `uninstall`); no agent command (§7.1 "host tool" rows) |
| `launchApp?(app)` → `LaunchAppResult` | `app.launch` | `AppLaunch` is the wire params (`id`, `activity?`, `args?`, `env?`, `deepLink?`, `coldStart?`) |
| `terminateApp?(id)`, `appState?(id)` → `AppState` | `app.terminate`, `app.state` | Same params and results |
| `startRecording?`, `stopRecording?` → `Recording`, `abortRecording?` | — | Host tool (`screenrecord`, `simctl io recordVideo`); the video is a file on the host |
| `keyboardState?`, `hideKeyboard?` | `keyboard.state`, `keyboard.hide` | Same results |
| `select?(target, option, options)` → `SelectResult` | — | Browser-native on web; on native a host composite (§7.1 "select an option"), done by core when the member is missing or answers `unsupported` |
| `listContexts?()` → `ContextList` | `context.list`, joined with web backend targets | The host does the join (§2.8, §4.5); WebViews without a target are in `uninspectable` |
| `attachContext?(id)` → `DriverSession` | — | Host only: opens a web backend session for the context and returns it as a scoped `DriverSession` |
| `onEvent?(listener)` | `GET /v1/events` frames | `event` → `name`; `v`, `session`, `seq` stay in the driver, which also handles `resume` and `gap` (§8) |
| `close()` | `session.stop`, then agent shutdown / forward removal | Idempotent |
| Rejection `PrismError` | Response `error` | `PrismError.fromWire(error)`; transport failures become host-synthesised codes (`agent-crashed`, `timeout`) |
| `CallOptions.timeoutMs` | Envelope `timeoutMs` | Per-call budget, not the auto-wait timeout. Moved to the envelope; never sent in `params` |
| `CallOptions.signal` | — | Host only; never sent. Aborting rejects with `cancelled` |

**Building `params`.** Every options type extends `CallOptions`. Agent drivers MUST strip `timeoutMs` and `signal` before using the remaining fields as the command's `params`: `timeoutMs` goes into the envelope, and `signal` is not serialisable. Agents ignore unknown parameter names (§5.2 rule 1), so a leak would not fail loudly. That makes it a driver-side rule, tested in each driver.

**Concurrency and closing.** Core may call a session from more than one async task (for example a test step and a failure-dump hook). The contract is:

1. A driver **serialises calls per session**. A call made while another runs waits for it, and the wait counts against its own `timeoutMs`. This mirrors the agent's single executor (§4.2) and also applies to web drivers.
2. A driver **handles `busy` itself**. On `busy` it polls `GET /v1/health` until `running` is null, then retries the command, all within the call's `timeoutMs` (§6.3 host guidance). `busy` never reaches core; if the budget runs out, the call rejects with `timeout`.
3. **`close()` cancels in-flight work.** Calls running or queued when `close()` is called reject with `cancelled`; agent drivers send `session.stop`, which marks the running command `cancelled` (§4.2). Calls made after `close()` reject with `session-not-found`. `close()` resolves once the session is released; a second call is a no-op.

Envelope fields (`v`, `id`, `session`, `timing`) never reach core: they stay inside the host driver. `timing.implicitWaitMs` should surface as a warning in the report (principle 5); how drivers report warnings is part of the runner/reporter work (P0-07). `wire.ts` exports the envelope types so the Android and iOS host drivers share one definition instead of two.

## 4. Required and optional members

Required members are what phase 0 needs from every driver: `info`, `capabilities`, `tree`, `tap`, `screenshot`, `close`. That matches the protocol's phase-0 commands (`hello`, `session.*`, `device.info`, `tree.get`, `action.tap` with `checks` and `settle`, `screen.screenshot`). Every driver that exposes a `web:*` context must also implement `find` for `css` and web `xpath` there (approved by the maintainer on 2026-11-30 for web drivers and extended to hybrid web contexts in review; protocol.md §3.2 revision 5).

| Member | Web drivers (CDP, BiDi, WIP) | Agent drivers (Android, iOS) | Core when it is missing or answers `unsupported` |
| --- | --- | --- | --- |
| `info`, `capabilities`, `tree`, `tap`, `screenshot`, `close` | Required | Required | — |
| `find` | **Required** for a `css` or `xpath` locator (with its `filter` and `nth`) in every web context the driver exposes. May answer `unsupported` for other kinds and for locators that combine `css`/`xpath` with other kinds | **Required** for `css` and `xpath` in each hybrid `web:*` context the driver exposes (phase 1, HYB-1), through its web backend; same `unsupported` latitude. Optional for the `native` context (phase 1, with `find.agent`) | Host kinds: `tree()` + `findInSnapshot` (protocol.md §3.2). `css` / web `xpath`: no fallback, fails with `unsupported` |
| `navigate` | Optional. A network or load failure rejects with `navigation-failed` (URL masked with `maskUrl`), a malformed URL with `invalid-request`; downloads and 204/205 responses succeed (protocol.md §6.3) | Not applicable in the native context; same rules in hybrid web contexts if offered | Fails with `unsupported` |
| `type` | Optional. Not a text field: `not-interactable` reason `not-editable`; read-only or disabled field: reason `disabled` (`details.readOnly: true` when read-only); no target and nothing focused: `element-not-found` with `details.focused: null` (protocol.md §7.4) | Optional (phase 1); same rules | Fails with `unsupported` |
| `hover` | Optional | Not applicable | Fails with `unsupported` |
| `getCookies`, `setCookies`, `clearCookies` | Optional; the Chromium driver has them (§4, Cookies) | Hybrid apps: through the web backend attached to a WebView (protocol 1.1 §4.5.2, §7.5, decision D9): Android P1-40, iOS phase 2. No WebView yet: `context-not-found` (retryable) | `app.signInWith` and `@prismtest/api`'s `applySession`/`readSession` fail with `unsupported` |
| `doubleTap`, `longPress`, `clear`, `setValue`, `swipe`, `scroll`, `scrollIntoView`, `drag`, `pinch`, `pressKey`, `back`, `home`, `hitTest`, `waitForIdle` | Optional | Optional (phase 1, or a platform limit such as `back` on iOS, `pinch` without `action.pinch`) | `scroll { until }`: host loop. Otherwise fails with `unsupported` naming the feature and the driver |

Core's rule:

- **Missing method:** fall back if a fallback exists (`find` → `tree` + host-side matching, §3.2; `scroll { until }` → host loop), else fail with `unsupported` naming the feature and the driver.
- **Present but `unsupported` for this input:** same fallback (for example an agent's `find` for a regex outside the portable subset). `css` and `xpath` in a native context have no fallback: core fails with `unsupported` before calling the driver ([`locator-engine.md`](./locator-engine.md) §3).
- **`find` stays optional in the `DriverSession` type**, because one type serves every platform and agent drivers add `find` only in phase 1. The `web:*` requirement is a contract checked by each driver's tests, not by the compiler; a driver without `find` makes every `css`/`xpath` locator fail with `unsupported`.
- **URLs in errors and logs** go through core's `maskUrl` (protocol.md §11 rule 9), so every driver masks the same way.
- **No match:** a driver's `find` rejects with `element-not-found` as the wire does; `findElements` turns that into an empty result (protocol.md §3.3, locator-engine.md L4).

Optional methods (not one `execute(cmd, params)` entry point) keep each call typed and let a driver declare exactly what it implements.

Core calls an optional member that has no fallback through `requireSessionMember(session, member, feature?)`, which returns the member bound to its session or throws `unsupportedMember(...)`: code `unsupported`, not retryable, `details: { feature, member, platform }` (`feature` is the caller's feature string, such as `app.install()`, when given, else the member name as in the phase 0 `unsupported` errors), and a message that names the feature the user called, the member and the platform, then says what to do instead (PRD principle 4). The next step per member is a `Record` over `OptionalSessionMember`, so a new optional member does not compile without one. `OPTIONAL_SESSION_MEMBERS` lists every optional member for wrappers that forward a session's members.

### Phase 1 members (P1-01)

A minor, additive change: every member is optional, no existing member changed, and a driver with only the phase 0 members still implements `DriverSession` (type test in `members.test.ts`). No protocol change either: the members map onto phase 1 commands and host tools that protocol 1.0 already lists (§7.1, §8). "Planned" names the roadmap task that implements the member.

| Member | Wire or host tool | Error codes (besides `timeout`, `cancelled`, `session-not-found`, `agent-crashed`) | Web drivers (CDP, BiDi) | Android | iOS | Core when missing |
| --- | --- | --- | --- | --- | --- | --- |
| `installApp(path)` → `InstalledApp` | Host: `adb install -r`, `simctl install` | `invalid-request`: file missing or not an app package (`details.path`), or the installer refused it (`details.installer`, for example `INSTALL_FAILED_UPDATE_INCOMPATIBLE`), message with the fix | Not applicable | Planned (P1-34) | Phase 2 (simulator) | `unsupported` |
| `uninstallApp(id)` | Host: `adb uninstall`, `simctl uninstall` | Resolves when not installed | Not applicable | Planned (P1-34) | Phase 2 | `unsupported` |
| `clearAppData(id)` | Host: `pm clear`; iOS by reinstalling | `app-not-running` with `details.state: 'notInstalled'`; `unsupported` where the platform cannot clear without the package (iOS devices) | Not applicable | Planned (P1-34) | Phase 2 | `unsupported` |
| `resetApp(id, { relaunch })` | Host: stop, clear, then `app.launch` | As `clearAppData` and `launchApp` | Not applicable | Planned (P1-34) | Phase 2 | `unsupported` |
| `launchApp(app)` → `LaunchAppResult` | `app.launch` | `app-not-running` (cannot be brought up; `details.state: 'notInstalled'` suggests `installApp`), `app-crashed`, `invalid-request` (malformed deep link, masked with `maskUrl`); `timeout` not retryable | Not applicable | Planned (P1-32 agent, P1-34 host) | Phase 2 | `unsupported` |
| `terminateApp(id)` | `app.terminate` | Resolves when the app is not running or not installed | Not applicable | Planned (P1-32 agent, P1-34 host) | Phase 2 | `unsupported` |
| `appState(id)` → `AppState` | `app.state` | `timeout` retryable (changes nothing) | Not applicable | Planned (P1-32 agent, P1-34 host) | Phase 2 | `unsupported` |
| `startRecording(options)`, `stopRecording()` → `Recording`, `abortRecording()` | Host: `screenrecord` chained past 3 minutes, `simctl io recordVideo` | `invalid-request`: start while recording, or stop with none started; `abortRecording` resolves when none is running | Left out: the plan keeps Chromium screencast frames in the trace instead (P1-25, decision D5) | Planned (P1-35) | Phase 2 (simulator) | `unsupported` |
| `keyboardState()` → `KeyboardState` | `keyboard.state` | `timeout` retryable (changes nothing) | Not applicable | Planned (P1-31/P1-34) | Phase 2 | `unsupported`; auto-wait skips the keyboard check |
| `hideKeyboard()` → `HideKeyboardResult` | `keyboard.hide` | `unsupported` on iOS when the keyboard has no dismiss or return key | Not applicable | Planned (P1-31/P1-34) | Phase 2 | `unsupported`; auto-wait then fails `keyboard-covering` (P1-05) |
| `select(target, option \| option[])` → `SelectResult` | Web: browser-native; native: host composite | `element-not-found` (no matching option yet; retryable; `details.option`, `details.options`), `not-interactable` reason `disabled` (element or option), `invalid-request` (several options for a single select), `unsupported` (not a select this driver can set, or `value` on native) | Planned (P1-15 Chromium, P1-23 Firefox) | Optional: core's composite (tap the `combobox`, then the option) covers it | Optional, as Android | Native: the composite (P1-05). Web: `unsupported` |
| `listContexts()` → `ContextList` | `context.list` + web backend targets | `timeout` retryable (changes nothing) | Planned: pages and frames (P1-16, P1-17) | Planned (P1-38) | Phase 2 | `unsupported`; native-only search (HYB-2 off) |
| `attachContext(id)` → `DriverSession` | Host: web backend attach | `context-not-found` (retryable: WebViews appear late) | Planned (P1-16, P1-17) | Planned (P1-38) | Phase 2 | `unsupported` |
| `onEvent(listener)` → unsubscribe | `GET /v1/events` | None: listener errors are ignored, lost events become `agent.warning` `event-gap` | Optional (no events in phase 1) | Planned (P1-32 agent, P1-34 host) | Phase 2 | No events: crashes still fail the next command with `app-crashed` |

Rules the members follow:

- **Lifecycle members take the app ID**, not the session's app, so a test can install, launch or clear a second app (a companion app, a share target). `resetApp` relaunches with the session's `AppSpec` when `id` is the session's app, else with `{ id }`. `uninstallApp` is idempotent so setup code can call it unconditionally.
- **Recordings are host files.** Videos run to megabytes, so `stopRecording` returns a path (`Recording.path`), never bytes; the caller owns the file. `abortRecording` stops and deletes the recording without pulling it to the host, for on-failure-only recording (P1-35). One recording per session; `close()` stops a running one and deletes its file, so an aborted test leaves no recorder process and no stray file (P1-35).
- **`select` falls back like `find`.** A web driver answers `unsupported` for an element it cannot set natively (a custom ARIA dropdown), and core then uses the composite it uses on native platforms; `value` exists only on web. `label` is matched after §3.4 normalisation, exact and case-sensitive.
- **Contexts are scoped sessions.** `attachContext` returns a `DriverSession` for that context instead of adding a `context` option to every member, so `FindOptions` keeps no `context` option and each existing member stays as it was. Hybrid actions in a scoped session are still injected natively (§4.5, D7). Attaching an attached context returns the same scoped session; `attachContext('native')` returns the session itself; closing the parent closes every scoped session.
- **Events are a closed union.** `DriverEvent` narrows `data` on `name`. Drivers drop unknown event names, as protocol §5.2 rule 3 says receivers do, so a new event reaches core only when core adds it to `DriverEventMap`. `alert.appeared` / `alert.dismissed` come with the alert members (not in P1-01), `metrics.sample` with phase 3. Listeners are called synchronously, must not throw (drivers ignore what they throw), and get no events after `close()`.
- **Known values are runtime constants** (§2 rule 3): `KNOWN_APP_STATES` (§7.1 `app.state`), `KNOWN_CRASH_KINDS` (§8 `app.crashed`), `KNOWN_DRIVER_EVENTS`, `KNOWN_VIDEO_FORMATS`. Values core receives are open strings (`AppState`, crash `kind`, `Recording.format`). `members.test.ts` compares `KNOWN_APP_STATES` and `KNOWN_DRIVER_EVENTS` with protocol.md (§7.1 `app.state` row, §8 phase 1 events); `protocol-sync.test.ts` compares `KNOWN_APP_STATES` with the schema's `KnownAppState`, and the fields of `WebViewDescriptor` (including the 1.1 `onScreen`) and of `WireContextListResult` (`wire.ts`, the agent's `context.list` result) with the schema's `WebViewDescriptor` and `ContextListResult`.

### Cookies (P0-25b, API-8)

Session sharing between API and UI tests moves cookies (api-testing.md §6). Three optional members, all on plain `SessionCookie` data (the shape `@prismtest/api`'s `ApiSession` holds, which now re-exports the type from core):

- `getCookies?(filter?)` returns the cookies of the browser or WebView store; `setCookies?(cookies, options?)` adds or replaces them, all or nothing: when it resolves, the store holds every cookie as given; when any cookie would not be stored it rejects with `invalid-request` and leaves the store as it was (messages name cookies and fields, never values). Drivers check each cookie with core's `checkSessionCookie` first (types; `expires` finite and not negative; `hostOnly: false` only for host names; `SameSite=None` and `__Secure-` need `secure`; `__Host-` needs `secure`, host-only and path `/`), because browser stores drop such cookies silently, and must catch any other dropped cookie themselves. A cookie whose `expires` is already past removes the matching stored cookie and stores nothing; `clearCookies?(filter?)` removes the selected ones, or all without a filter.
- `CookieFilter` (`urls`, `domain`, `name`, plus `CallOptions`) is checked and matched by core's `compileCookieFilter`, so every driver filters by the same rules: RFC 6265 domain and path matching and `Secure` (https/wss and loopback hosts) for `urls`; `domain` also selects subdomains. `SameSite` is not applied (it depends on the requesting page). Partitioned (CHIPS) cookies are not read.
- `expires` is epoch milliseconds; a host-only cookie has `hostOnly: true` (CDP: domain without a leading dot). Without `hostOnly`, a leading dot on `domain` means a domain cookie and no dot a host-only one: core's `isHostOnlyCookie` is that rule, and drivers, `compileCookieFilter`, `checkSessionCookie` and `@prismtest/api` (`ApiSession`, `importSession`) all use it. `domain` never carries a port (`localhost:3000` is refused with `invalid-request`).
- Masking: **no cookie value appears in a report, whatever its length** (P0-25e, maintainer decision 2026-12-15; a behaviour change: before it, values under 16 characters, or 8 under a secret-looking name, stayed readable). Drivers pass the cookies `getCookies` returns and `setCookies` takes to core's `registerCookieSecrets` (`app.signInWith` does too), which applies two rules:
  - Values that are plausibly secrets are registered as secrets and masked as a substring everywhere: any value of 16 characters or more, and a value of 8 or more of a cookie whose name looks secret by the rule `maskUrl` and environment masking use (`isSecretParamName`: `token`, `sess`, `auth`, `key`, `jwt`, …, or the word `sid`).
  - Every other value (`sid=7`, `consent=true`) is registered as a cookie **pair** (`registerCookiePair`): `maskSecrets` masks it where it follows its name (`consent=***`), never as a bare word, because a registered secret is masked as a substring everywhere and `true` or `control` would vanish from every later report. `httpOnly` is not a signal: servers set it on consent, preference and A/B cookies too. `getCookies()` without a filter registers every cookie in the browser, which is why the rules have to hold for cookies a test never asked about.

  Where cookies are structured data they are masked whatever the value, at the point they become text: `Cookie`/`Set-Cookie` header values (`maskCookieHeader`: `sid=***; Path=/`), cookie objects and lists in an error's `details`, `expected` and `actual` (`maskCookieData`, applied by the runner's `serializeError`, which also masks those cookies in the error's message, as pairs and as printed `value: '…'` fields), and `console.log` of the cookies a driver returns (`fromCdpCookie` results carry a non-enumerable `util.inspect.custom` from `hideCookieValueInInspect`, so code and `JSON.stringify` still see the real value). Driver and core error messages name cookies and fields, never values (`checkSessionCookie`, `setCookies` refusals and undo errors). See runner.md §7 for the runner side (what is found where, cost) and api-testing.md for `@prismtest/api`.

  **Known limits** (runner.md §7 has the full list): masking is not complete. A value in other text that is not `name=value` (`sid: 7`) stays readable unless it is a registered secret or the same error's structured data held that cookie; JSON cookie objects are masked by their `name` (`{"name":"sid","value":"***"}`, P0-33) unless that name was never registered, the object is split across writes or escaped inside a JSON string, every line has a prefix (a prefixed child-process log), the value follows more than 256 characters of non-JSON (a long JSONC comment) or comes more than 256 characters after a member nested more than 64 levels deep, or a token that is not JSON comes before the `name` member (`{"value":"7", // c` then `"name":"sid"}`); so does cookie data not shaped like a cookie or a header (`{ sid: '7' }`, a `Map` from name to value), a pair whose name holds a `'` or a character outside the RFC 6265 token set, a URL-encoded or decoded form of a registered value, pairs past the `maxCookiePairs` cap (default 10,000; the run warns once), and output printed before the cookie was registered. `hideCookieValueInInspect` covers `util.inspect` of that object only: `JSON.stringify`, a spread copy and `structuredClone` show the real value.
- Timeouts: `setCookies` is all or nothing against cookies the store refuses, not against `timeout` or `cancelled`. A call stopped while the driver writes or undoes the batch can leave part of it stored; read the store back or clear it after such a rejection.
- Optional, and **never an agent command**: native-only drivers leave the members out and core answers `unsupported`. A hybrid app's WebView cookies go through the web backend attached to the WebView (protocol 1.1 `cookies.*`, §4.5.2, §7.5, decision D9), because the agent runs in its own process and cannot reach the app's cookie store.

The Chromium driver uses the browser-level `Storage` domain (its page lives in the browser's default context), never `Network`, so the driver's rule that the `Network` domain is on only during `navigate` holds; a real-browser test checks that no `Network` event arrives during cookie calls. A filtered clear sets each selected cookie again with an expiry in the past (CDP has no filtered `Storage` delete). `Storage.setCookies` fails as a whole only when Chrome cannot build a cookie; a cookie its store then drops is not reported, so `setCookies` reads the store back (a snapshot is taken first) and, when a cookie is missing, removes the batch's stored cookies, restores the ones they replaced, and rejects. The undo is limited to what the batch could have changed: cookies with a name in the batch, plus cookies that disappeared from a domain the batch wrote (Chrome's per-domain eviction). A cookie of another name that the page's server sets, renews or deletes between the two reads is left as the server left it (on a domain the batch wrote, a deleted one is put back: the driver cannot tell it from an eviction). A restored cookie keeps its name, value, domain, path, flags, SameSite, expiry, `sourceScheme` and `sourcePort`; only CDP's `priority` is not restored, so Chrome gives it the default (`Medium`), which changes no cookie a test sees. The cookie calls act on the browser's default context, which is right while each test has its own browser; when browsers are shared per worker with a context per test (backlog B-06), they must pass that context's `browserContextId`.

The Chromium driver's page session auto-attaches to frame targets with `Target.setAutoAttach` (`autoAttach: true`, `waitForDebuggerOnStart: true`, `flatten: true`, no `filter`), and so does each frame target's session, for the incremental closed-shadow-root check (P0-06d, `packages/web/README.md`, "Frames"). `setAutoAttach` replaces a session's whole setting, so any later call on those sessions, for example for WEB-4 frame or worker support, must send the same flags. A new frame target then stays paused until the driver has turned on its frame events, or for at most 2 s; other auto-attached targets (workers, worklets) are resumed and detached at once. A `filter` must not be used to leave workers out: in Chrome 158 a worker that the filter excludes still waits for a debugger and never runs.

## 5. Deliberately not in this task

| Not here | Where |
| --- | --- |
| Locator engine: `by.*` builders, platform branch selection, matching on a snapshot, text normalisation, innermost rule ([`locator-engine.md`](./locator-engine.md)); XPath projection is a follow-up | P0-04 |
| Auto-wait and retrying `expect`: retry loop, back-off, `stableMs` choice, `scrollIntoView` on `off-screen`, timeouts per action | P0-05 |
| User-facing `launch()` (CORE-1): config schema, choosing a driver for `browser` / `android` / `ios` / `cloud`, driver registration | P0-18, see [`launch.md`](./launch.md) (web and Android names registered; iOS and cloud later) |
| Hybrid contexts: driver members `listContexts` and `attachContext` are in (P1-01); `app.webview(name)` (P1-38) and automatic context switching (HYB-2, P1-39) are not. `FindOptions` has no `context` option on purpose: a scoped session from `attachContext` replaces it | P1-38, P1-39 |
| App lifecycle (CORE-8), screen recording (CORE-9), `select`, keyboard state and hide: driver members are in (P1-01); the user-facing `App` methods and the `select` composite are not | P1-05, P1-34, P1-35 |
| Device controls (CORE-7), alerts (`alert.*` commands and events) | Later minor changes to this interface |
| Events: `onEvent` with `app.crashed`, `app.stateChanged`, `webview.created`, `webview.destroyed`, `agent.warning` are in (P1-01); `alert.*` events come with the alert members | — |
| A per-worker browser with a context per test (`newContext`) | P1-10 |
| Wire transport (HTTP client, auth token, gzip, artifact download, `busy` polling) | Android and iOS host drivers; a shared transport may move into core later if both need the same code |

## 6. Open points for review

1. **Swipe/scroll direction.** Resolved in P0-02a (protocol §7.3): `swipe` names the finger's movement; `scroll` and the `scrollIntoView` result name the viewport's movement over the content. The `Direction` TSDoc says so.
2. **Capability list.** Resolved in P0-02a: protocol §5.4 and the schema's `KnownCapability` list all names, including `locator.native.nspredicate` and `locator.native.classchain`; the sync test covers them.
3. **`offset` on `longPress`, `clear` and `setValue`.** Resolved in P0-02a: the schema now allows `offset` on tap and double tap only, matching the §7.1 table and these types.
4. **`password` invariant** (`text`/`value` null) is documented, not enforced by the type, because drivers build nodes from a computed boolean and a discriminated union would force branching everywhere. Conformance fixtures (§14 Q13) should check it.
5. **Error codes for app lifecycle** (P1-01). Protocol 1.0 has no `app-not-installed` or `install-failed` code, so `installApp` uses `invalid-request` (with `details.installer`), and `launchApp` and `clearAppData` use `app-not-running` with `details.state: 'notInstalled'`. Adding dedicated codes is a protocol minor version (P1-02 could take it); the reviewer and maintainer should say whether they want them.
6. **`terminateApp` and `appState`** (P1-01). Resolved in review: they are members, because protocol §7.1 has `app.terminate` and `app.state` in phase 1 and P1-32 and P1-34 implement them. `members.test.ts` compares `KNOWN_APP_STATES` with the §7.1 `app.state` row and `KNOWN_DRIVER_EVENTS` with the §8 phase 1 events.
7. **Discarding a recording** (P1-01). Resolved in review: `abortRecording` stops and deletes a recording without pulling it, so on-failure-only recording (P1-35) does not copy every video to the host.
