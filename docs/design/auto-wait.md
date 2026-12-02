# Design note: auto-wait and retrying `expect` v0 in `@prismtest/core`

| | |
| --- | --- |
| Task | P0-05 |
| Requirements | CORE-5, CORE-6 |
| Protocol version | 1.0.0, revision 5 ([`protocol.md`](./protocol.md) §6.3, §7.1, §7.4, §9.2, §9.3, §9.5) |
| Status | Draft, for review |
| Code | `packages/core/src/wait/*.ts`, exported from `packages/core/src/index.ts` |

## 1. Public API

```ts
import { act, by, expect, setAutoWaitDefaults, type DriverSession } from '@prismtest/core';

declare const session: DriverSession;

// Actions with auto-wait (CORE-5).
await act(session, by.role('button', { name: 'Sign in' }), { kind: 'tap' });
await act(session, by.label('Email'), { kind: 'type', text: 'ada@example.com' }, { timeoutMs: 3_000 });
await act(session, undefined, { kind: 'type', text: 'hello' }); // into the focused element

// Retrying assertions (CORE-6).
await expect(session, by.text('Order placed')).toBeVisible();
await expect({ session, locator: by.testId('total') }).toHaveText('€42.00');
await expect(session, by.role('progressbar')).toBeHidden({ timeoutMs: 10_000 });
await expect(session, by.role('listitem')).not.toHaveCount(0);

// Configurable timeouts: process-wide defaults, per-call override.
const previous = setAutoWaitDefaults({ actionTimeoutMs: 20_000 });
```

| Export | Purpose |
| --- | --- |
| `act(session, locator \| undefined, action, { timeoutMs?, signal? })` | One action with auto-wait. `action` is data: `{ kind: 'tap' \| 'doubleTap' \| 'hover', offset? }`, `{ kind: 'longPress', durationMs? }`, `{ kind: 'clear' }`, `{ kind: 'setValue', value }`, `{ kind: 'type', text, mode?, secret? }`. Resolves with the driver's `ActionResult` (`TypeResult` for `type`) |
| `expect(session, locator)`, `expect({ session, locator })` | `LocatorAssertions`: `toBeVisible`, `toBeHidden`, `toBeEnabled`, `toHaveText`, `toHaveValue`, `toHaveCount`, and `.not` |
| `BoundLocator` | `{ session, locator }`. What `app.find()` (P0-18) should return, so the PRD sketch `expect(app.find(by.text(id))).toBeVisible()` works unchanged |
| `DEFAULT_ACTION_TIMEOUT_MS` (10 000), `DEFAULT_EXPECT_TIMEOUT_MS` (5 000), `getAutoWaitDefaults()`, `setAutoWaitDefaults(partial)` | Defaults; `set` returns the previous value |
| `AUTO_WAIT_BACKOFF_MS` | `[0, 50, 100, 250, 500]`, then 500 |
| `nearestCandidates(snapshot, locator, max?)` | "Did you mean" ranking for `element-not-found` |

**Why these shapes.** The PRD's sketch is `expect(app.find(locator))`, but `app` is P0-18. `expect(session, locator)` works today and `expect({ session, locator })` is the form `app.find()` will return, so neither changes later. Actions are data (like locators) so traces and reports can record them; `app.tap(locator)` in P0-18 becomes a one-line wrapper over `act`. `timeoutMs` in these options is the auto-wait budget, not the driver's per-command `CallOptions.timeoutMs` (driver-interface.md §3), which keeps the driver default.

## 2. Action auto-wait (protocol.md §9.3, phase 0 two-round-trip path)

Each attempt, until the deadline:

1. `findElements(session, locator, { max: 5, settle: { maxWaitMs: 200, quietMs: 50 } })`. The locator is resolved again every time; scoping is by locator (`within`), never by a `NodeRef` kept across attempts (locator-engine.md §3.1).
2. `total === 0`: wait. `total > 1`: fail at once with `ambiguous`, listing up to 5 matches (role, name, path).
3. Call the driver on `{ node: { snapshotId, nodeId } }` with `checks: { visible, enabled, onScreen, unobscured: true, stableMs }`; `stableMs` is 0 when the resolving call reported `idle.settled: true`, else 50. The driver runs the checks once (§9.2).
4. Pause 0, 50, 100, 250, 500 ms, then 500 ms, capped at the time left. There is always a first attempt (even with `timeoutMs: 0`) and a last attempt at the deadline.

`type` without a locator skips steps 1–3: it calls `session.type(undefined, text)` with no checks (§7.1: checks apply to `type` only with a target).

### 2.1 Error handling

| Error | Handling |
| --- | --- |
| `element-not-found` (also from `findElements` as an empty result) | Retry. On timeout: `element-not-found` with `details.nearest` from one fresh `tree()` (2 s budget, failures ignored) and a "Closest: …" sentence |
| `element-not-found` with `details.focused: null` (untargeted `type`) | Retry. On timeout: "nothing had input focus … tap the text field first, or pass its locator". **No `nearest`, no tree call**, no `locator` in details (§6.3: consumers check `focused === null` first) |
| `stale-node`, `stale-snapshot`, `context-not-found`, `busy` | Retry (next attempt re-resolves). `busy` should never reach core (the driver handles it); tolerated if it does |
| `not-interactable`, reasons `off-screen`, `not-visible`, `zero-size`, `disabled`, `keyboard-covering`, `system-alert`, `obscured`, `unstable` | Retry. On timeout: `not-interactable` with the same `reason`, the node's facts and the driver's last message, plus a hint per reason |
| `off-screen` | Phase 0 has no `element.scrollIntoView`, so it is retried like any other check. The timeout message says "Phase 0 cannot scroll elements into view (scrollIntoView arrives in phase 1)" and `details.scrollIntoView: 'unavailable in phase 0'` |
| `keyboard-covering` | No `keyboard.hide` in phase 0: retried; the message says so |
| `not-interactable` `not-editable`, `outside-within`, `keyboard-unavailable` | Fail at once (`FINAL_NOT_INTERACTABLE_REASONS`) |
| `timeout` | Retried once if `retryable` (a stateless command such as `tree.get`), else fail at once (§6.3: an action may already have happened) |
| A retry-list code with `retryable: false` from the agent | Fail at once: the agent's flag wins |
| Unknown code (newer peer) | Retry iff `retryable` (§5.2) |
| `ambiguous`, `unsupported`, `cancelled`, `agent-crashed`, `app-*`, `session-*`, `navigation-failed`, `internal`, … | Fail at once. `agent-crashed` needs an agent restart, which is the runner's job, not a retry |
| Missing driver method (`hover`, `type`, …) | `unsupported` before the first attempt |
| `signal` aborted | `cancelled` ("… was cancelled after 1.2s (3 attempts)"); the pause ends at once and nothing more is called |

Fail-fast errors keep their code and reason, get `retryable: false`, and the message is prefixed with what was being done (`tap on role=button name~"Pay" failed: …`). Timeout errors carry `details.timedOut: true`, `timeoutMs`, `elapsedMs`, `attempts`, `locator`, `lastError` (the driver's error as JSON) and, where a node was found, `match` (ID, role, name, testId, visible, onScreen, enabled, bounds).

**Secrets.** Auto-wait never quotes typed text. With `secret: true`, or when the target node is a password field (which also sends `secret: true` to the driver), every occurrence of the text in a driver error's message and details is replaced by `***` before it is rethrown or stored.

## 3. Retrying `expect`

Each matcher polls `findElements` (same settle and back-off) until it passes or its timeout expires.

| Matcher | Passes when | No match |
| --- | --- | --- |
| `toBeVisible()` | one match, `visible` | fails; `not` / `toBeHidden()` pass |
| `toBeHidden()` | = `not.toBeVisible()` | passes |
| `toBeEnabled()` | one match, `enabled` | fails, also under `not` |
| `toHaveText(s \| RegExp, { exact? })` | one match whose `text ?? name` matches | fails, also under `not` |
| `toHaveValue(s \| RegExp, { exact? })` | one match whose `value` matches; a password field never matches and its value is never shown | fails, also under `not` |
| `toHaveCount(n)` | `total === n` | counts as 0 |

- **Strict.** Element matchers fail at once with `ambiguous` when more than one element matches, and suggest `toHaveCount()`.
- **Text.** Both sides are normalised as in protocol §3.4. A string compares the whole string, case-sensitively (`exact` defaults to `true`, because an assertion should be precise); `exact: false` is the locator rule (case-insensitive substring). A `RegExp` is tested as is (`g`/`y` removed so `lastIndex` cannot leak between polls).
- **Failures** reject with `PrismError` code `assertion-failed` (host only, never on the wire), `retryable: false`, and a message of the form: `expect(testId="total").toHaveText("Paid") failed after 5.0s (12 checks). Expected: text "Paid". Received: text "Pending". Last snapshot abc.s-14: 1 match, text "Pending" (visible, on screen, enabled). Check the expected text, or wait for the state that shows it.` `details`: `matcher`, `negated`, `expected`, `received`, `locator`, `timeoutMs`, `elapsedMs`, `attempts`, `total`, `snapshotId`, `node` (facts; text and value null for password fields), `lastError`.
- **Lookup errors** that `act` would retry keep `expect` polling (the message then reports the last error); others fail at once (for example `by.css` in a native session gives `unsupported`).

## 4. Timeouts

The PRD requires configurable timeouts (CORE-5) but gives no values, and protocol §9.5 leaves them to this task.

| Timeout | Default | Why |
| --- | --- | --- |
| Action auto-wait | **10 s** | Mobile screens on CI emulators often need several seconds after a navigation or transition; equal to the protocol's per-command default, and well inside a typical 30 s test timeout |
| `expect` | **5 s** | Assertions usually check a screen that is already there; failing faster keeps red runs short (the Jest/Playwright convention) |

Precedence: per call (`{ timeoutMs }`) > process-wide `setAutoWaitDefaults()` > built-in default. The runner (P0-07) will map its config file and per-test overrides onto `setAutoWaitDefaults`. Values must be finite and >= 0 (`invalid-request` otherwise). In-flight driver calls keep their own per-command budget, so an attempt that starts just before the deadline can finish after it; the deadline is checked between attempts.

## 5. Not in this task

| Not here | Where |
| --- | --- |
| `element.scrollIntoView` on `off-screen`, `keyboard.hide` on `keyboard-covering` | Phase 1 (agents implement the commands), then the special cases of §9.3 step 3 |
| One-round-trip path (`action.<verb> { target: { locator } }` with `find.agent`) | Phase 1 |
| `checks.within` refresh (`context.list`) for hybrid web actions | Phase 1 (HYB-*) |
| `scrollTo` suggestion in `element-not-found` when a scrollable container exists | With `app.scrollTo` (D5) |
| `app.tap()`, `app.find()`, `launch()` | P0-18 |
| Reporting skipped or shortened waits (principle 5), traces of each attempt | Runner and reporters (P0-07) |
| Generic value assertions (`expect(1).toBe(1)`) in the same `expect` | With the runner (P0-07) |

## 6. Open points for review

1. **Default timeouts (10 s / 5 s)** are a proposal; the PRD is silent. A maintainer should confirm them.
2. **`assertion-failed`** is a new host-only error code, outside protocol §6.3. Alternative: a separate `AssertionError` class.
3. **Driver `nearest` is lost.** `findElements` maps a driver's `element-not-found` to an empty result and drops `details.nearest`, so auto-wait recomputes candidates on the host from one extra snapshot. A follow-up could carry `nearest` in `FindElementsResult`.
4. **Strict `toBeHidden`.** Two matching hidden elements fail with `ambiguous` rather than pass. This matches the action rule; it may be too strict for lists.
