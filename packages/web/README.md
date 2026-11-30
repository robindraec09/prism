# @prismtest/web

Prism's web driver. Phase 0 (P0-06, WEB-1): Chromium, Chrome and Edge over the Chrome DevTools
Protocol, spoken directly over `--remote-debugging-pipe`. No Playwright, Puppeteer, Selenium or
chromedriver, no WebSocket library, no runtime dependencies besides `@prismtest/core`.

```ts
import { chromium } from '@prismtest/web';

const session = await chromium.launch({ headless: true });
await session.navigate?.('https://example.com');
const found = await session.find?.({ kind: 'css', selector: 'a' });
const link = found?.matches[0];
if (found && link) await session.tap({ node: { snapshotId: found.snapshotId, nodeId: link.node.id } });
const png = await session.screenshot();
await session.close();
```

Tests normally reach this through core (`launch()`, locators, auto-wait), not directly.

## Which browser runs

1. The `executablePath` launch option.
2. The `PRISM_CHROMIUM_PATH` environment variable.
3. The first of Chrome, Chromium and Edge in their standard install locations (macOS
   `/Applications` and `~/Applications`, Windows program folders, Linux `PATH`,
   `/opt/google/chrome`, `/snap/bin`).

Nothing is downloaded. Every session gets a fresh temporary profile, removed on `close()`. On
Linux as root (containers) `--no-sandbox` is added automatically.

## What the driver does

| `DriverSession` member | How |
| --- | --- |
| `tree` | `DOMSnapshot.captureSnapshot` (structure, layout, styles) joined with `Accessibility.getFullAXTree` (roles, names, states), mapped to the normalised tree of `docs/design/protocol.md` §2 |
| `find` | `css` (`querySelectorAll`), `xpath` (`document.evaluate`) and `testId` evaluated in the page, optionally below a `scope` node, without a full snapshot: one walk of the page numbers the nodes, then only the matches and their ancestors get DOM facts, `DOM.describeNode` and `Accessibility.getPartialAXTree`, through the same field rules as `tree()` (see below). Other kinds answer `unsupported` so core's locator engine (P0-04) matches them on `tree()` |
| `tap` | One-shot checks in the page (§9.2: off-screen, not-visible, zero-size, disabled, obscured via `elementFromPoint` through shadow roots, unstable), retargeting, staleness check (§7.2), then `Input.dispatchMouseEvent` |
| `type`, `pressKey` | `Input.dispatchKeyEvent` per character (`method: 'keys'`) into text fields (text-like `<input>` types, `<textarea>`, contenteditable); `replace` selects the current value first |
| `navigate` | `Page.navigate`, waits for that navigation's `load` |
| `screenshot` | `Page.captureScreenshot` (PNG or JPEG, optional DIP region) |
| `waitForIdle`, `settle` | DOM quiet for `quietMs` (MutationObserver), up to `maxWaitMs` |
| `close` | `Browser.close`, then kills the process group and removes the profile |

If the page navigates while a call runs (a redirect, a reload), `tree`, `find`,
`waitForIdle` and `screenshot` run again on the new document within the call's budget; an
action answers retryable `stale-node` (node targets) or `stale-snapshot` (locator targets), and
core's auto-wait re-resolves.

A call that times out or is cancelled stops waiting, but script already running inside the
page (a settle wait, a stability sample, an input event being handled) runs to completion.

## Error codes (interim choices)

Protocol 1.0 has no codes for some web failures yet. Until it does, the driver answers:

| Situation | Code | Notes |
| --- | --- | --- |
| `navigate` to a malformed URL or unsupported scheme (`ERR_INVALID_URL`, `ERR_UNKNOWN_URL_SCHEME`, `ERR_DISALLOWED_URL_SCHEME`) | `invalid-request` | `details.url`, `details.errorText` |
| `navigate` fails on the network (DNS, refused, TLS, …) | `app-not-running` | `details.errorText` from Chrome. Proposal: `navigation-failed` |
| `type` into something that is not a text field (checkbox, button, nothing focused) | `not-interactable`, `retryable: false`, no reason | `details.notEditable` names the element. Proposal: reason `not-editable` |
| `type` into a disabled or read-only text field | `not-interactable`, reason `disabled` (retryable) | |
| No browser found at launch | `unsupported` | `details.feature: 'browser'`, `details.searched` |
| Browser would not start | `app-not-running` | |

## Phase 0 limits

- One tab, main frame only: an `iframe` is a leaf node; frames are not searched (WEB-4).
- `css` and `xpath` do not pierce shadow roots (WEB-4). `tree()` and `testId` do include
  open shadow trees.
- `settle` and `waitForIdle` watch DOM mutations of the document only, not inside shadow roots.
- Dialogs are not handled: an open `alert()`, `confirm()` or `prompt()` blocks page script,
  so calls time out until it is closed (WEB-4).
- No downloads, uploads or network interception yet (WEB-4, WEB-5).
- `tree()` fetches the whole accessibility tree each time: about 40 ms on a 400-node page and
  well over a second on an 8,000-node page. `find` does not (P0-06b).

## How `find` stays fast (P0-06b)

`find` (and `tap`/`type` with a locator target) answers from the page instead of from a full
`DOMSnapshot.captureSnapshot` + `Accessibility.getFullAXTree`, so its cost follows the number
of matches, not the size of the page:

1. One page script evaluates the locator and walks the normalised tree once (flat tree for open
   shadow roots, as the snapshot does) to get document order, the scope check and `searched`.
2. The driver applies `filter` and `nth` (`filter.enabled` fetches one partial accessibility
   node per candidate) and cuts to `max`.
3. A second script returns the selected matches and their ancestors with their DOM facts;
   `DOM.describeNode` and `Accessibility.getPartialAXTree` per element add backend IDs, roles,
   names and states. A third computes their text once the roles are known.

The result is a *partial snapshot*: it has a normal snapshot ID, counts toward
`snapshotRetain`, and holds the matches and their ancestors, so node refs, the staleness check,
scopes, retargeting and `ancestors` work as with `tree()`. Fields come from the same rules
(`elementRole`/`elementNode` in `tree.ts`); an integration test checks that every element on a
page full of edge cases gets exactly the node `tree()` gives it. `find` is not cut at 5,000
nodes: it searches the whole page (`truncated: false`).

Page script cannot see closed shadow roots. When a match's ancestor chain has a closed shadow
root, or a scope cannot be reached from the page, `find` falls back to a full snapshot and
answers from it. `testId` searches open shadow trees, as before.

Median latency, headless Chrome 153 on a 2-core Linux container (`pnpm --filter
@prismtest/web bench`, 30 iterations):

| Call | 406 nodes, before | after | 8,006 nodes, before | after |
| --- | --- | --- | --- | --- |
| `find(css)` | 47.4 ms | 5.6 ms | 1560 ms | 42.6 ms (2,001 matches) |
| `find(testId)` | 37.7 ms | 4.8 ms | 1446 ms | 14.8 ms |
| `find(testId)` + `tap(node)` | 47.2 ms | 16.8 ms | 1416 ms | 33.3 ms |
| `tap(testId locator)` | 50.0 ms | 16.7 ms | 1378 ms | 33.2 ms |
| `tree()` | 39–52 ms | 50–54 ms (unchanged) | 1344–1649 ms | 1595–1771 ms (unchanged) |

A tap costs one or two 16.7 ms frames: input events are delivered on the next frame, so a
short `find` before it often fits in the same frame.

## Scripts

- `pnpm --filter @prismtest/web test`: unit tests (recorded CDP fixtures, fake transport) and
  the real-browser integration test, which is skipped with a message when no browser is found.
- `pnpm --filter @prismtest/web bench`: action latency against a local browser (after `build`).
- `node packages/web/scripts/record-fixture.mjs`: re-records `src/fixtures/fixture-page.cdp.json`
  from `scripts/fixture-page.html` (after `build`).
