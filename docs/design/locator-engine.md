# Design note: locator engine v0 in `@prismtest/core`

| | |
| --- | --- |
| Task | P0-04 |
| Requirements | CORE-2, CORE-3 |
| Protocol version | 1.0.0 ([`protocol.md`](./protocol.md) §2.3, §3) |
| Status | Draft, for review |
| Code | `packages/core/src/locator/*.ts`, exported from `packages/core/src/index.ts` |

## 1. Public API

```ts
import { by, findElements, findInSnapshot, type DriverSession } from '@prismtest/core';

declare const session: DriverSession;

// Builders: plain locator data (the protocol §3.1 AST).
const signIn = by.platform({
  web: by.role('button', { name: 'Sign in' }),
  android: by.testId('sign_in'), // also matches com.shop:id/sign_in
  ios: by.testId('signInButton'),
});
by.text('My orders');
by.text(/^Order #\d+$/, { nth: 0 });
by.label('Email', { exact: true });
by.css('form button[type=submit]');

// One-shot resolution in a session (no waiting; auto-wait is P0-05).
const result = await findElements(session, signIn, { max: 1 });

// Canonical host-side matching on a snapshot.
const snapshot = await session.tree();
findInSnapshot(snapshot, by.role('textbox', { filter: { visible: true } }));
```

| Export | Purpose |
| --- | --- |
| `by.role(role, { name?, exact?, nth?, filter?, includeWebContent? })` | `role` locator. `role` is `KnownRole`; unknown roles throw |
| `by.text(text \| RegExp, { exact?, … })`, `by.label(…)` | `text` / `label` locators |
| `by.testId(value, opts?)`, `by.css(selector, opts?)` | `testId` / `css` locators |
| `by.platform({ web?, android?, ios?, default? }, opts?)` | CORE-3 overrides; at least one branch |
| `findInSnapshot(snapshot, locator, { context?, scope?, max?, ancestors? })` | Protocol §3.3 on a snapshot → `FindResult` |
| `findElements(session, locator, FindOptions)` | Driver `find` first, else `tree()` + `findInSnapshot` (§3.2 fallback) |
| `resolvePlatform(locator, branch)`, `platformBranchFor(context, platform)` | Branch selection, at any depth |
| `normaliseText`, `foldCase`, `compileTextMatch` | Protocol §3.4 text rules |
| `isHostResolvable(locator)`, `describeLocator(locator)` | Helpers for drivers, errors and reports |

Builders validate input and throw `PrismError` `invalid-request` (empty text, unknown role, regex flags other than `i`, `exact` with a regex, non-integer `nth`, `by.platform({})`). Not added yet: builders for `and`, `or`, `within`, `xpath` and `native`. The matcher supports `and`/`or`/`within` because protocol §3.2 puts their canonical implementation in P0-04; their user-facing shape (functions or chaining such as `.within()`) is left to the `app.find` API work so it is designed once.

## 2. Matching rules (protocol §3.3, §3.4) and the choices made where the protocol is silent

Implemented as written: role vocabulary with unknown roles treated as `generic`; `role` + accessible name; `text` falls back to `name` when no `text` matches; `label` matches `name`; `testId` exact, plus the part after `:id/` on Android; `webContent` nodes skipped unless `includeWebContent`; order match → filter → innermost (`text`, `label`) → `nth`; text normalisation (NFC, zero-width removal, `White_Space` → space, collapse, trim) on both sides; default case-insensitive substring; `exact` whole-string case-sensitive.

Clarifications the agents' implementations must match. They should become conformance fixtures (`docs/design/protocol-fixtures/`, §14 Q13) and, if accepted, sentences in protocol §3.3:

| # | Question | Choice | Why |
| --- | --- | --- | --- |
| L1 | Is the `text` → `name` fallback decided before or after `filter`? | **Before** (step 2), as the §3.3 order says | Literal reading; a hidden text match therefore blocks the fallback |
| L2 | Over which nodes is the fallback decided inside `within` / `and`? | Over the candidates that locator sees: inside `within`, the scope's descendants; inside `and`, the same candidates as every other operand | `within(dialog, text 'OK')` must not fail because some other "OK" text exists outside the dialog. Operand order never changes the result |
| L3 | Innermost rule inside `and` | A `text`/`label` operand without `nth` does not apply innermost itself; `and` applies it once to the intersection | Otherwise the common `and(role button, text 'Save')` never matches an iOS button (its inner `StaticText` wins the innermost rule and is not a button). Operands with `nth` keep the plain order, since `nth` must count after innermost |
| L4 | `nth` out of range, or no match | `findInSnapshot` returns `total: 0`, never throws | Auto-wait (P0-05) owns turning "nothing yet" into `element-not-found` after retries |
| L5 | Options on a `platform` node (`nth`, `filter`, `includeWebContent`) | Applied to the chosen branch's result, by wrapping it in a one-operand `and` | Keeps `ResolvedLocator` free of `platform` without losing the options |
| L6 | `includeWebContent` on a combinator | Inherited by its operands | `{ and: [...], includeWebContent: true }` otherwise silently ignores web content |
| L7 | Android `:id/` rule in web contexts of an Android snapshot | Not applied (native context only) | `data-testid` values have no package prefix |
| L8 | Default search context of a snapshot | The root's kind: `native`, or every `web:*` context (page and its frames) | Iframe content is otherwise unreachable on web; `context` narrows to one |
| L9 | Root `path` | `[]` (the §12.4 example has no entry for the root) | |

**Case folding.** JavaScript has no simple-case-folding API. `foldCase` maps each code point through upper then lower case, keeping it when either step yields more than one code point, and keeps U+0131 (dotless i) unchanged. This gives the same equalities as `CaseFolding.txt` status C + S for the cases tested (final sigma, micro sign, long s, Kelvin, ẞ/ß, titlecase digraphs, Greek symbol forms, Cherokee, Deseret, İ and ı kept apart, ß ≠ ss). A table generated from `CaseFolding.txt` is the exact alternative if a conformance fixture ever disagrees.

**Regex.** The host compiles any JavaScript pattern with flag `i` or none and tests it, unanchored, against the normalised node string. The portable-subset check (§3.4) matters only when sending a regex to an agent, which phase 0 does not do.

## 3. `by.css`: decision

The sources agree on the main point and contradict each other on one detail:

- protocol §3.1 / §3.2: `css` is "web contexts only, evaluated by the browser", in phase 0 and later; shadow DOM piercing is the web driver's job.
- `DriverSession.find` TSDoc: the driver resolves "browser-side for `css`/`xpath` on web".
- driver-interface.md §4 listed "`css` in a native context" as a case where core falls back to `tree` + host matching. That fallback cannot work: the normalised tree has no DOM, classes or attributes beyond `raw`, so the host cannot evaluate a selector.

**Choice (minimal and consistent):**

1. Core never evaluates CSS. `findInSnapshot` rejects `css` with `unsupported`, saying the browser evaluates it and pointing to the driver's `find()`.
2. `findElements` sends a locator that contains `css` to `session.find` in web sessions. If the driver has no `find`, or answers `unsupported`, the call fails with `unsupported` (there is no host fallback).
3. In a native context, `css` fails with `unsupported` **before any driver call**, and the message suggests `by.platform({ web: by.css(…), default: … })`. driver-interface.md §4 is corrected to say so.
4. A locator that mixes `css` with host kinds (for example `within(css, role)`) goes to the driver whole; core does not split it.

So the P0-06 Chromium driver must implement `find` for at least `css` (and may answer `unsupported` for the other kinds, which core then resolves on a snapshot). **Flag for review:** this makes `find` effectively required for web drivers, while the driver interface lists it as optional.

`xpath` follows the same path on web. Native XPath (host-side XML projection, protocol §3.5) and `native` queries (agent only) are rejected on the host with `unsupported` for now.

## 4. Not in this task

| Not here | Where |
| --- | --- |
| Waiting, retrying, `element-not-found` with `nearest` suggestions, strictness (`ambiguous`) | P0-05 |
| `launch()`, `app.find`, `app.tap(locator)` | P0-18 |
| Builders for `and` / `or` / `within` / `xpath` / `native`; native XPath projection | Follow-up tasks |
| Searching several contexts (native, then each WebView: HYB-2) | Phase 1 |
| Conformance fixtures shared with Kotlin and Swift | Follow-up with `android-engineer` / `ios-engineer` |
