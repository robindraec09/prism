# Design note: locator engine v0 in `@prismtest/core`

| | |
| --- | --- |
| Task | P0-04 |
| Requirements | CORE-2, CORE-3 |
| Protocol version | 1.0.0 ([`protocol.md`](./protocol.md) §2.3, §3) |
| Status | Draft; L3/L4 (P1–P3) accepted 2026-11-30 and folded into protocol.md §3.3 |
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

Clarifications the agents' implementations must match. L1, L2 and L5–L9 only fill gaps the protocol leaves open. L3 and L4 changed protocol semantics; the maintainer **accepted them on 2026-11-30** (see §2.1). All of them are now normative text in protocol.md §3.3 (revision 5, P0-02b), and the conformance fixtures in [`protocol-fixtures/`](./protocol-fixtures/README.md) cover L1–L4 and L6–L9 (L5 through the one-operand `and` it produces).

| # | Status | Question | Choice | Why |
| --- | --- | --- | --- | --- |
| L1 | Clarification, protocol §3.3 step 2 | Is the `text` → `name` fallback decided before or after `filter`? | **Before** (step 2), as the §3.3 order says | Literal reading; a hidden text match therefore blocks the fallback |
| L2 | Clarification, protocol §3.3.2 | Over which nodes is the fallback decided inside `within` / `and`? | Over the nodes that leaf may match: inside `within`, the scope's descendants; inside `and`, the nodes the **other** operands matched (operands that hold a text leaf and have no `nth` are evaluated last, restricted to the intersection of the rest) | `within(dialog, text 'OK')` must not fail because some other "OK" text exists outside the dialog, and `and(role button, text 'Save')` must find an Android `ImageButton` named "Save" even when a heading's text says "Unsaved changes". Operand order never changes the result. A `scope` is not restricted: it delimits a region. In an `and` whose operands **all** hold text leaves (for example `and(text 'Pay', text 'now')`) there is nothing to restrict to, so each fallback is decided over the full pool the `and` sees |
| L3 | **Accepted amendment** (2026-11-30), protocol §3.3.1 | Innermost rule inside combinators | See the precise rule below | Otherwise `and(role button, text 'Save')` never matches an iOS button: its inner `StaticText` wins the innermost rule and is not a button |
| L4 | **Accepted amendment** (2026-11-30, host API only), protocol §3.3 | `nth` out of range, or no match | `findInSnapshot` and `findElements` return `total: 0` and never throw; `findElements` maps a driver's `element-not-found` to the same empty result | Auto-wait (P0-05) owns turning "nothing yet" into `element-not-found` after retries, and both resolution paths return one shape. **The wire is unchanged:** agents still answer `element-not-found`, as protocol §3.3 ("No match") says |
| L5 | Clarification, protocol §3.2 | Options on a `platform` node (`nth`, `filter`, `includeWebContent`) | Applied to the chosen branch's result, by wrapping it in a one-operand `and` | Keeps `ResolvedLocator` free of `platform` without losing the options |
| L6 | Clarification, protocol §3.3 | `includeWebContent` under combinators | Inherited downwards; webContent nodes are dropped only where a leaf is evaluated, using `inherited \|\| leaf.includeWebContent`. So an operand's own flag is never lost under `and`, `or`, `within` or the L5 wrapper. `searched` counts webContent nodes when any locator in the tree sets the flag | `{ and: [...], includeWebContent: true }` and `and(role button, text('Pay', { includeWebContent: true }))` both behave as written |
| L7 | Clarification, protocol §3.1 | Android `:id/` rule in web contexts of an Android snapshot | Not applied (native context only) | `data-testid` values have no package prefix |
| L8 | Clarification, protocol §3.3 step 1 | Default search context of a snapshot | The root's kind: `native`, or every `web:*` context (page and its frames) | Iframe content is otherwise unreachable on web; `context` narrows to one |
| L9 | Clarification, protocol §10.1 | Root `path` | `[]` (the §12.4 example has no entry for the root) | |

**L3, precisely.** A locator *holds a text leaf* when it is `text` or `label`, an `and`/`or` with an operand that holds one, or a `within` whose `target` holds one (`scope` does not count). While evaluating:

1. A locator that holds a text leaf passes "defer" to its operands (and to a `within` target). A `within` scope is evaluated as an independent locator: no deferral, no restriction.
2. The **owner** applies the innermost step: a locator that holds a text leaf and either was not told to defer or has its own `nth`. So the owner is the outermost locator in a chain of `and`/`or`/`within`-target links without `nth`, and any locator with `nth` owns its own subtree (`nth` must count after innermost). A locator with `nth` also ignores L2 restrictions from its parent, for the same reason.
3. The owner drops each of its matches that has a descendant among **its own** matches, after its `filter` and before its `nth`.
4. **Exception for `or`:** an `or` owner tracks which direct operand each match came from. A match from an operand that holds no text leaf always survives. A match from a text-holding operand is dropped only when it has a descendant among the matches of text-holding operands. `and` with two or more operands keeps rule 3.
5. **Provenance passes through** (added in review of P0-02b, pending maintainer confirmation; protocol §3.3.1 rule 5): a one-operand `and` (the L5 wrapper) and a `within` carry their operand's or target's provenance, and a nested `or` contributes its provenance match by match, so `or(A, or(B, C))` equals `or(A, B, C)`. Before this, `by.platform({ default: or(text, testId) }, { filter })` and `within(app, or(text, testId))` lost the `testId` match.

Consequences, all covered by tests (and by the shared fixtures for the cases on the protocol §12.3 snapshot): `and(role button, or(text 'Save', text 'Speichern'))`, `and(role button, within(window, text 'Sign in'))`, nested `and` and the L5 wrapper all find the iOS button; `and(text 'Pay', text 'now')` finds a row "Pay now" whose child says "Pay"; a top-level `or(text 'Sign in', testId 'signInButton')` returns both the button (from `testId`) and its `StaticText`, and `or(role dialog, text 'Error')` keeps the dialog; `or(text 'Sign in', label 'Sign in')` returns only the inner `StaticText`. Before the amendment, protocol §3.3 read literally applied innermost inside each `text`/`label` leaf.

### 2.1 Protocol changes (accepted 2026-11-30)

**Accepted by the maintainer on 2026-11-30, including the `or` exception (P1 rule 4), and folded into protocol.md §3.3 (revision 5, task P0-02b).** The conformance fixtures in [`protocol-fixtures/`](./protocol-fixtures/README.md) cover them, and core runs the fixtures against `findInSnapshot`. The table is kept as the record of what was proposed.

| # | Change to protocol §3.3 | Wire effect |
| --- | --- | --- |
| P1 (L3), **accepted** → §3.3.1 | Replace step 4 with the owner rule above, **including the `or` exception (rule 4), which needs its own decision**: the alternative is to apply rule 3 to `or` as well, so `or(role dialog, text 'Error')` would drop a dialog whose text says "Error". Rule 4 keeps every match a non-text operand asked for; rule 3 is simpler for agents to implement | Changes which nodes `element.find` returns for combinators holding `text`/`label`; agents with `find.agent` must implement the same rule |
| P2 (L2), **accepted** → §3.3.2 | State that the `text` → `name` fallback is decided among the nodes the leaf may match: the scope's descendants under `within`, the other operands' matches under `and` | Same as P1 |
| P3 (L4), **accepted** → §3.3 "No match" | State that the host's matching API reports "no match" as an empty result, and that `element.find` keeps answering `element-not-found` | None: documents the host side only |

**Case folding.** JavaScript has no simple-case-folding API. `foldCase` maps each code point through upper then lower case, keeping it when either step yields more than one code point, and keeps U+0131 (dotless i) unchanged. This gives the same equalities as `CaseFolding.txt` status C + S for the cases tested (final sigma, micro sign, long s, Kelvin, ẞ/ß, titlecase digraphs, Greek symbol forms, Cherokee, Deseret, İ and ı kept apart, ß ≠ ss). A table generated from `CaseFolding.txt` is the exact alternative if a conformance fixture ever disagrees. **Unicode version:** `toUpperCase`/`toLowerCase` follow the Unicode data of the Node.js build (V8 + ICU), and Kotlin (`android.icu`) and Swift tables follow theirs, so results for newly encoded letters can differ by runtime. Conformance fixtures should pin a Unicode version and use only characters stable in it.

**Regex.** The host compiles any JavaScript pattern with flag `i` or none and tests it, unanchored, against the normalised node string. The portable-subset check (§3.4) matters only when sending a regex to an agent, which phase 0 does not do. Non-ASCII case-insensitive regexes (`/ÉTÉ/i`) work on the host but are outside the portable subset; fixtures that use them must be marked host-only.

## 3. `by.css`: decision

The sources agree on the main point and contradict each other on one detail:

- protocol §3.1 / §3.2: `css` is "web contexts only, evaluated by the browser", in phase 0 and later; shadow DOM piercing is the web driver's job.
- `DriverSession.find` TSDoc: the driver resolves "browser-side for `css`/`xpath` on web".
- driver-interface.md §4 listed "`css` in a native context" as a case where core falls back to `tree` + host matching. That fallback cannot work: the normalised tree has no DOM, classes or attributes beyond `raw`, so the host cannot evaluate a selector.

**Choice (minimal and consistent):**

1. Core never evaluates CSS. `findInSnapshot` rejects `css` with `unsupported`, saying the browser evaluates it and pointing to the driver's `find()`.
2. `findElements` sends a locator that contains `css` to `session.find` in web sessions. If the driver has no `find`, or answers `unsupported`, the call fails with `unsupported` (there is no host fallback).
3. A locator that mixes `css` with host kinds (for example `within(css, role)`) goes to the driver whole; core does not split it.
4. In a native context, `css` fails with `unsupported` **before any driver call**, and the message suggests `by.platform({ web: by.css(…), default: … })`. driver-interface.md §4 is corrected to say so. Native `xpath` is rejected the same way (protocol §3.2 resolves it on the host, and host XPath is not implemented yet).
5. `by.css` rejects `includeWebContent`: it selects native accessibility nodes of WebViews, which CSS never sees.

So the P0-06 Chromium driver must implement `find` for at least `css` (and may answer `unsupported` for the other kinds, which core then resolves on a snapshot). **Decided 2026-11-30:** web drivers MUST implement `find` for `css` and web `xpath` (protocol.md §3.2, driver-interface.md §4).

`xpath` follows the same path on web. `native` queries (agent only) go to the driver's `find` and are rejected with `unsupported` when it cannot resolve them.

## 3.1 `scope` on the tree fallback

A `FindOptions.scope` refers to a node of an earlier snapshot, but the fallback's `tree()` returns a new `snapshotId`. `findElements` therefore remembers, per session, the last 4 snapshots it returned (the agent's `snapshotRetain` default): the full snapshot on the host path, the matches (path and fingerprint) on the driver path. It finds the scope node again as protocol §7.2 describes: by node ID when the session has `tree.persistentIds`, otherwise by child-index path; then the fingerprint (`role`, `testId`, `nativeType`, `text`, `name`) must be unchanged. Failures: `stale-snapshot` when the scope's snapshot is not remembered (never returned by `findElements`, or evicted), `stale-node` when the node is missing, gone, or shows different content (with `details.expected` / `details.actual`). Both are retryable, so auto-wait re-finds the scope. A scope taken from a snapshot the caller fetched with `session.tree()` directly is not remembered.

**Contract and limits of the scope cache:**

- Only `snapshotId`s returned by `findElements` itself are remembered (last 4 per session). A raw `NodeRef` from `session.tree()` or `findInSnapshot` gives `stale-snapshot` on the fallback path.
- Without `tree.persistentIds`, re-resolution is by path plus fingerprint, so it can rebind to a look-alike node: a different node at the same path with the same `role`, `testId`, `nativeType`, `text` and `name` (a recycled row showing the same data). This is the residual risk protocol §7.2 accepts.
- An empty driver result carries no `snapshotId` when the driver's `element-not-found` names none (neither `details.snapshotId` nor `details.nearest[0].snapshotId`); `FindElementsResult` types this.
- **Recommendation for P0-05:** auto-wait should scope by locator (`within(scopeLocator, target)`), re-resolved on every attempt, rather than holding a scope `NodeRef` across retries. Node scopes are for one-shot calls.

## 4. Not in this task

| Not here | Where |
| --- | --- |
| Waiting, retrying, `element-not-found` with `nearest` suggestions, strictness (`ambiguous`) | P0-05 |
| `launch()`, `app.find`, `app.tap(locator)` | P0-18 |
| Builders for `and` / `or` / `within` / `xpath` / `native`; native XPath projection | Follow-up tasks |
| Searching several contexts (native, then each WebView: HYB-2) | Phase 1 |
| Running the shared conformance fixtures ([`protocol-fixtures/`](./protocol-fixtures/README.md)) in the Kotlin and Swift suites | `android-engineer` / `ios-engineer`, with `find.agent` |
