# Design note: auto-wait and retrying `expect` v0 in `@prismtest/core`

| | |
| --- | --- |
| Task | P0-05 |
| Requirements | CORE-5, CORE-6 |
| Protocol version | 1.0.0, revision 5 ([`protocol.md`](./protocol.md) §5.4, §6.3, §7.1, §7.4, §9.2, §9.3, §9.5) |
| Status | Draft, for review (revised after review of PR #26) |
| Code | `packages/core/src/wait/*.ts`, exported from `packages/core/src/index.ts` |

## 1. Public API

```ts
import { act, by, expect, setAutoWaitDefaults, type DriverSession } from '@prismtest/core';

declare const session: DriverSession;

// Actions with auto-wait (CORE-5).
await act(session, by.role('button', { name: 'Sign in' }), { kind: 'tap' });
await act(session, by.label('Email'), { kind: 'type', text: 'ada@example.com' }, { timeoutMs: 3_000 });
await act(session, undefined, { kind: 'type', text: '1234', secret: true }); // into the focused element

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
| `PrismAssertionError`, `HOST_ERROR_CODES` | Assertion failures (`assertion-failed`, host only; §3) |
| `DEFAULT_ACTION_TIMEOUT_MS` (10 000), `DEFAULT_EXPECT_TIMEOUT_MS` (5 000), `getAutoWaitDefaults()`, `setAutoWaitDefaults(partial)` | Defaults; `set` returns the previous value and rejects unknown keys |
| `AUTO_WAIT_BACKOFF_MS` | `[0, 50, 100, 250, 500]`, then 500 |
| `nearestCandidates(snapshot, locator, max?)` | "Did you mean" ranking for `element-not-found` |

**Why these shapes.** The PRD's sketch is `expect(app.find(locator))`, but `app` is P0-18. `expect(session, locator)` works today and `expect({ session, locator })` is the form `app.find()` will return, so neither changes later. Actions are data (like locators) so traces and reports can record them; `app.tap(locator)` in P0-18 becomes a one-line wrapper over `act`. `timeoutMs` in these options is the auto-wait budget for the whole call; each driver call inside gets its own per-command `CallOptions.timeoutMs` (§4).

**Name clash.** In a file that also uses Vitest's or Jest's `expect`, import Prism's under another name: `import { expect as prismExpect } from '@prismtest/core'`. The Prism runner (P0-07) will provide one `expect` for values and locators.

## 2. Action auto-wait (protocol.md §9.3, phase 0 two-round-trip path)

Each attempt, until the deadline:

1. `findElements(session, locator, { max: 5, settle: { maxWaitMs: 200, quietMs: 50 }, timeoutMs })`. The locator is resolved again every time; scoping is by locator (`within`), never by a `NodeRef` kept across attempts (locator-engine.md §3.1).
2. `total === 0`: wait. `total > 1`: fail at once with `ambiguous`, listing up to 5 matches (role, name, path).
3. Call the driver on `{ node: { snapshotId, nodeId } }` with `checks: { visible, enabled, onScreen, unobscured: true, stableMs }`. `stableMs` is 0 only when the resolving call reported `idle.settled: true` **and** the session advertises `idle.signal` (§5.4: without it, `settled` is not a real idle signal); else 50. The driver runs the checks once (§9.2). Driver methods are called on the session (`session.tap(…)`), so class-based sessions keep their `this`.
4. Pause 0, 50, 100, 250, 500 ms, then 500 ms, capped at the time left. There is always a first attempt (even with `timeoutMs: 0`) and a last attempt at the deadline.

`type` without a locator skips steps 1–3: it calls `session.type(undefined, text)` with no checks (§7.1: checks apply to `type` only with a target).

### 2.1 Error handling

| Error | Handling |
| --- | --- |
| `element-not-found` (also from `findElements` as an empty result) | Retry. On timeout: `element-not-found` with `details.nearest` and a "Closest: …" sentence (§2.2) |
| `element-not-found` from the action itself (node gone between find and act) | Retry. On timeout: "the element kept disappearing", with the driver's `nearest` if it sent any, else the host's |
| `element-not-found` with `details.focused: null` (untargeted `type`) | Retry. On timeout: "nothing had input focus … tap the text field first, or pass its locator". **No `nearest`, no tree call**, no `locator` in details (§6.3: consumers check `focused === null` first) |
| `stale-node`, `stale-snapshot`, `context-not-found`, `busy` | Retry (next attempt re-resolves). `busy` should never reach core (the driver handles it); tolerated if it does |
| `not-interactable`, reasons `off-screen`, `not-visible`, `zero-size`, `disabled`, `keyboard-covering`, `system-alert`, `obscured`, `unstable` | Retry. On timeout: `not-interactable` with the same `reason`, the node's facts and the driver's last message, plus a hint per reason |
| `off-screen` | Phase 0 has no `element.scrollIntoView`, so it is retried like any other check. The timeout message says "Phase 0 cannot scroll elements into view (scrollIntoView arrives in phase 1)" and `details.scrollIntoView: 'unavailable in phase 0'` |
| `keyboard-covering` | No `keyboard.hide` in phase 0: retried; the message says so |
| `not-interactable` `not-editable`, `outside-within`, `keyboard-unavailable` | Fail at once (`FINAL_NOT_INTERACTABLE_REASONS`) |
| `timeout` from the driver | Retried once if `retryable` (a stateless command such as `tree.get`), else fail at once (§6.3: an action may already have happened) |
| A driver call that does not answer within its budget + 2 s | Core stops waiting: non-retryable `timeout` ("the driver did not answer tap() within 3.0s … check the driver logs"). The call is left running |
| A retry-list code with `retryable: false` from the agent | Fail at once: the agent's flag wins |
| Unknown code (newer peer) | Retry iff `retryable` (§5.2) |
| `ambiguous`, `unsupported`, `cancelled`, `agent-crashed`, `app-*`, `session-*`, `navigation-failed`, `internal`, … | Fail at once. `agent-crashed` needs an agent restart, which is the runner's job, not a retry |
| Missing driver method (`hover`, `type`, …) | `unsupported` before the first attempt |
| `signal` aborted | `cancelled` ("… was cancelled after 1.2s (3 attempts)") at once, also while a driver call or the `nearest` lookup is pending (some drivers ignore `signal`); nothing more is called |

Fail-fast errors keep their code and reason, get `retryable: false`, and the message is prefixed with what was being done (`tap on role=button name~"Pay" failed: …`). Timeout errors give the time actually waited and the timeout (`after 10.4s (timeout 10.0s, 23 attempts)`) and carry `details.timedOut: true`, `timeoutMs`, `elapsedMs`, `attempts`, `locator`, `lastError` (the driver's error as JSON) and, where a node was found, `match` (ID, role, name, testId, visible, onScreen, enabled, bounds).

### 2.2 `nearest` candidates

Driver candidates (`details.nearest` on an `element-not-found` the action returned) are used as sent. Otherwise core takes one `tree()` with a 500 ms budget (core stops waiting after 1 s; failures give no candidates; an abort gives `cancelled`) and ranks it with `nearestCandidates`: similarity of the locator's literal strings to each node's name, text and test ID, with a penalty for a wrong role. Inside `within(scope, target)` only descendants of nodes the scope matches are ranked. The lookup runs after the deadline, because the candidates must describe the final screen; its small budget bounds the overrun. These host candidates have **no `snapshotId`**: their snapshot is not one `findElements` remembers, so its node IDs are not usable later. `nearestCandidates(snapshot, …)` called directly keeps the caller's `snapshotId`.

### 2.3 Secrets

Auto-wait never quotes typed text. With `secret: true`, or when the located target is a password field (which also sends `secret: true` to the driver), every occurrence of the text inside string values of a driver error (message and details, walked recursively; keys, numbers and booleans untouched) is replaced by `***`. Errors that are not `PrismError`s are rebuilt as plain errors with a masked message and stack. Whenever a secret is involved, `cause` is dropped, because it may hold the text in a form that cannot be inspected.

**Untargeted `type` into a password field:** without a locator auto-wait cannot see the focused element, so it cannot infer `secret`. Pass `secret: true` for passwords, PINs and tokens (documented on `TypeAction`).

## 3. Retrying `expect`

Each matcher polls `findElements` (same settle, back-off, per-call budget and abort handling as `act`) until it passes or its timeout expires.

| Matcher | Passes when | No match | Several matches |
| --- | --- | --- | --- |
| `toBeVisible()` | one match, `visible` | fails | `ambiguous` |
| `toBeHidden()` = `not.toBeVisible()` | no match is `visible` | passes | passes if all hidden (decision below) |
| `toBeEnabled()` | one match, `enabled` | fails, also under `not` | `ambiguous` |
| `toHaveText(s \| RegExp, { exact? })` | one match whose `text` matches; `text` falls back to `name` except for `textbox` and `searchbox`, whose name is a label | fails, also under `not` | `ambiguous` |
| `toHaveValue(s \| RegExp, { exact? })` | one match whose `value` matches | fails, also under `not` | `ambiguous` |
| `toHaveCount(n)` | `total === n` | counts as 0 | counted |

- **Unreadable state.** A password field's text and value cannot be read. `toHaveText`, `toHaveValue` and their `.not` forms all fail on one ("a password field, whose value cannot be read … fails with and without .not"); otherwise `not.toHaveValue('x')` would always pass.
- **Text.** Both sides are normalised as in protocol §3.4. A string compares the whole string, case-sensitively (`exact` defaults to `true`, because an assertion should be precise); `exact: false` is the locator rule (case-insensitive substring). A `RegExp` is tested as is (`g`/`y` removed so `lastIndex` cannot leak between polls).
- **Failures** reject with `PrismAssertionError`: code `assertion-failed`, `retryable: false`, `matcher`, `negated`, and `expected` / `actual` values reporters can diff (for example `'Paid'` / `'Pending'`, `3` / `2`, `true` / `false`). The message: `expect(testId="total").toHaveText("Paid") failed after 5.0s (timeout 5.0s, 12 checks). Expected: text "Paid". Received: text "Pending". Last snapshot abc.s-14: 1 match, text "Pending" (visible, on screen, enabled). Check the expected text, or wait for the state that shows it.` `details`: `matcher`, `negated`, readable `expected` and `received`, `locator`, `timeoutMs`, `elapsedMs`, `attempts`, `total`, `snapshotId`, `node` (facts; text and value null for password fields), `lastError`.
- **Lookup errors** that `act` would retry keep `expect` polling (the message then reports the last error); others fail at once (for example `by.css` in a native session gives `unsupported`, a lookup the driver never answers gives `timeout`).

**`assertion-failed` is a host-only code** (pending maintainer confirmation): listed in `HOST_ERROR_CODES`, documented in protocol.md §6.3 and driver-interface.md §2, never on the wire; a sync test keeps it out of `KnownErrorCode` and the schema.

**Decision pending confirmation: the hidden check is not strict.** `toBeHidden()` and `not.toBeVisible()` pass when no match is visible, however many matches there are (for example two hidden copies of a dialog during a transition). They look at up to 100 matches; with more, and none of those visible, the result cannot be known and the matcher fails. The other element matchers stay strict, like actions.

## 4. Timeouts

The PRD requires configurable timeouts (CORE-5) but gives no values, and protocol §9.5 leaves them to this task.

| Timeout | Default | Why |
| --- | --- | --- |
| Action auto-wait | **10 s** (pending confirmation) | Mobile screens on CI emulators often need several seconds after a navigation or transition; equal to the protocol's per-command default, and well inside a typical 30 s test timeout |
| `expect` | **5 s** (pending confirmation) | Assertions usually check a screen that is already there; failing faster keeps red runs short (the Jest/Playwright convention) |
| Per driver call inside an attempt | time left until the deadline, read right before the call (so a slow lookup shrinks the action's budget), at least 1 s | Sent as `CallOptions.timeoutMs`, so the agent's own deadline matches auto-wait's. The agent adds a gesture's duration itself (protocol.md §9.1 point 5), so core does not add it to `timeoutMs` |
| Core stops waiting for a driver call | that budget + the gesture's duration (long press: `durationMs`, default 800 ms) + 2 s (the host transport grace of §9.5) | Bounds a stuck device or a driver that ignores `timeoutMs` |
| `nearest` lookup after a timeout | 500 ms (core stops waiting after 1 s) | Small, because it runs after the deadline. **Revisit after P0-10** measures iOS app-snapshot times (risk R2): a full iOS snapshot may not fit in 500 ms, which would only lose the candidates, not fail the test |

Precedence for the auto-wait timeout: per call (`{ timeoutMs }`) > `setAutoWaitDefaults()` > built-in default. The defaults are **process-global**: they apply to every session and test in the process (and module copy), including concurrent tests; restore the returned value to scope a change to one test. The runner (P0-07) will map its config file and per-test overrides onto them. Values must be finite and >= 0, and unknown keys are rejected (`invalid-request`).

**How far past the deadline a call can end.** The deadline is checked between attempts, and each driver call gets at least 1 s, so an attempt that starts just before the deadline can end up to about 1 s later (plus a gesture), or 3 s later if the driver does not answer at all. After a timeout on a missing element, the `nearest` lookup adds at most 1 s. Errors report the time actually waited (`elapsedMs`) next to the timeout.

**An abandoned call keeps running.** When core stops waiting for a call (its give-up limit, or an abort), it cannot stop the call itself: the agent or browser may still be working on it, and its late answer is ignored. Drivers serialise calls per session (driver-interface.md §3), so the **next** call on that session — the next attempt, the `nearest` lookup, the next test step or a failure-dump screenshot — queues behind the abandoned one and spends its own budget waiting. After a give-up `timeout`, the session should be treated as suspect; the runner (P0-07) decides whether to close it.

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
2. **`assertion-failed`** as a declared host-only code (`HOST_ERROR_CODES`, `PrismAssertionError`): pending maintainer confirmation.
3. **Non-strict hidden check** (§3): pending maintainer confirmation.
4. **Driver `nearest` from `findElements` is lost.** `findElements` maps a driver's `element-not-found` to an empty result and drops `details.nearest`, so auto-wait recomputes candidates on the host from one extra snapshot. A follow-up could carry `nearest` in `FindElementsResult`.
5. **`nearest` inside `and` / `or`.** Only `within` chains at the top of the locator narrow the search region; a `within` nested in `and`/`or` searches the whole tree.
