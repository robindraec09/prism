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
| `type`, `pressKey` | `Input.dispatchKeyEvent` per character (`method: 'keys'`) into text fields (§7.4: text-like `<input>` types, `<textarea>`, contenteditable elements and a contenteditable `body`); `replace` selects the current value first. With a target, editability is checked with the tap's other checks, before the click. Without one, the focused element is found from the top document's `activeElement` through open shadow roots and same-origin frames. The field's window and the field are focused before the first key, so typing works on a page that never had focus |
| `navigate` | Refuses schemes a page does not load (see below) before sending anything, then `Page.navigate` and a wait for that navigation's `load`. The `Network` domain is on only until `Page.navigate` answers, to see the main document's status (a 204/205 is told apart from a real abort that way). If the call times out or is cancelled before `Page.navigate` answers, the driver sends `Page.stopLoading` first, so the session is usable at once |
| `screenshot` | `Page.captureScreenshot` (PNG or JPEG, optional DIP region) |
| `waitForIdle`, `settle` | DOM quiet for `quietMs` (MutationObserver), up to `maxWaitMs` |
| `close` | `Browser.close`, then kills the process group and removes the profile |

If the page navigates while a call runs (a redirect, a reload), `tree`, `find`,
`waitForIdle` and `screenshot` run again on the new document within the call's budget; an
action answers retryable `stale-node` (node targets) or `stale-snapshot` (locator targets), and
core's auto-wait re-resolves.

A call that times out or is cancelled stops waiting, but script already running inside the
page (a settle wait, a stability sample, an input event being handled) runs to completion.

**The driver owns the CDP `Network` domain** of its page session. It turns the domain on and
off around each `navigate` and assumes nothing else does: code that enables `Network` on the
same session (a future network capture, WEB-5, or a test that reaches into the connection)
must coordinate with `navigate`, or its events stop after the next navigation.

## Error codes

The driver answers with the codes of protocol revision 5 (§6.3, §7.4). Every URL in a message
or in `details` goes through core's `maskUrl` first (§11 rule 9): userinfo becomes `***@` and
secret query and fragment parameters become `***`. Every error a session call rejects with
passes through one place that masks the URLs in its message and in every string of its
`details`, so URLs quoted by a locator (`details.locator.selector`), a node name
(`details.found.name`), a fingerprint or an exception from the page are masked too, as is
browser output in a launch error. Snapshots are not masked: `raw.href` (with
`include.raw`) keeps the link as the page has it.

| Situation | Code | Notes |
| --- | --- | --- |
| `navigate` fails on the network or the load fails: DNS, refused or reset connection, TLS, a real abort | `navigation-failed` (not retryable) | `details.url` (masked), `details.errorText` from Chrome (`net::ERR_CONNECTION_REFUSED`, …). The message says to check that the server is running and the base URL |
| `navigate` to a URL whose scheme a page does not load: anything but `http`, `https`, `file`, `data`, `about`, `blob`, `filesystem`, `view-source` and the browser's own (`chrome`, `chrome-untrusted`, `devtools`, `edge`). That includes `mailto:` and `ftp:`, which Chromium would hand to the operating system (possibly opening another app), `javascript:`, which it would run in the page, and `localhost:3000/` without `http://` | `invalid-request`, before anything is sent to the browser | `details.url` (masked), `details.scheme` |
| `navigate` to a malformed URL, a scheme the browser rejects (`ERR_INVALID_URL`, `ERR_UNKNOWN_URL_SCHEME`, `ERR_DISALLOWED_URL_SCHEME`) or a blocked port (`ERR_UNSAFE_PORT`) | `invalid-request` | `details.url` (masked), `details.errorText` |
| `navigate` runs out of time, or is cancelled | `timeout` (not retryable), or `cancelled` | A navigation still waiting for the server is stopped (`Page.stopLoading`) |
| `navigate` gets an HTTP error status (404, 500), including Chrome's own page for one without a body (`ERR_HTTP_RESPONSE_CODE_FAILURE`) | success | The page loaded; `navigate` waits for its `load` |
| `navigate` to a download, or to a 204/205 response (both `ERR_ABORTED`) | success, at once | The page stays in place. Downloads are refused (`Browser.setDownloadBehavior` `deny`), so nothing is written to disk |
| `type` into a target that is not a text field, or with no target while the focused element is not one | `not-interactable`, reason `not-editable` (not retryable) | `details.found`: `{ role, nativeType, name }`. Checked before the click and before the other checks |
| `type` into a disabled text field | `not-interactable`, reason `disabled` (retryable) | Whatever the requested checks, at its place in the §9.2 order |
| `type` into a read-only text field (`readonly`, `aria-readonly="true"`) | `not-interactable`, reason `disabled` (retryable) | `details.readOnly: true`; the message says read-only |
| `type` with no target while nothing has focus (`activeElement` is null, or a `body` that is not contenteditable) | `element-not-found` (retryable) | `details.focused: null`; no locator |
| `type` with no target while focus is inside a cross-origin frame | `unsupported` (not retryable) | `details.feature: 'cross-origin-frame'`. §7.4 counts such a frame as focused and has the driver check and type through the frame's own context; this driver does not attach to frame targets yet (WEB-4), so it cannot check the element and does not type blind |
| `type` with no target while focus is inside a closed shadow root (`activeElement` is the host of a closed root) | `unsupported` (not retryable) | `details.feature: 'closed-shadow-root'`: page script cannot read the focused element, so the driver cannot check it |
| No browser found at launch | `unsupported` | `details.feature: 'browser'`, `details.searched` |
| Browser would not start | `app-not-running` | |

## Phase 0 limits

- One tab, main frame only: an `iframe` is a leaf node; frames are not searched (WEB-4).
  `type` without a target does follow focus into same-origin frames; focus in a cross-origin
  frame gives `unsupported` (see above).
- `css` and `xpath` do not pierce shadow roots (WEB-4). `tree()` and `testId` do include
  open shadow trees.
- `settle` and `waitForIdle` watch DOM mutations of the document only, not inside shadow roots.
- Dialogs are not handled: an open `alert()`, `confirm()` or `prompt()` blocks page script,
  so calls time out until it is closed (WEB-4).
- No downloads, uploads or network interception yet (WEB-4, WEB-5). Downloads are refused.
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

Page script cannot see closed shadow roots, so `find` falls back to a full snapshot when:

- a `testId` find runs on a document that has a closed shadow root anywhere (scripted or
  declarative). A test ID inside a closed tree is found, and counts for `total`, `nth` and
  `searched`, exactly as in `tree()`. To know, every `testId` find also reads the whole DOM
  with `DOM.describeNode` (`depth: -1`, `pierce`), which does not enable the DOM agent; that
  costs about 5 ms on a 400-node page and 90 ms on an 8,000-node page;
- a match's ancestor chain has a closed shadow root (`css` and `xpath` cannot match inside
  closed trees, as before);
- a scope cannot be reached from the page.

The page can change between the round trips of a find. The first script starts a
`MutationObserver` (document and open shadow roots: child lists and `slot` attributes), and
the later ones also check that candidates are still connected where the walk found them. If
anything moved, the driver asks again, up to three times, then answers from a full snapshot.
A changing page never makes `find` fail.

`filter.enabled` is decided in the page when it is certain (no `:disabled` element, no
`aria-disabled` attribute and no custom element on the candidate or its ancestors, since
custom elements can set `ariaDisabled` through `ElementInternals`, which page script cannot
read; or `aria-disabled="true"` on the candidate itself); only the other candidates get a
partial accessibility node. Bounds are rounded as the snapshot rounds them (enclosing
rectangle in 1/64 px).

Content that `content-visibility` skips (an off-screen `auto` section, a closed `<details>`,
`hidden="until-found"`) has no box on either path. The page scripts never measure it or read
its style, because that makes Chrome lay it out, and later `tree()` calls would see it.
`checkVisibility()` is only called with `contentVisibilityAuto: true`; without that option it
lays the content out as well. One case is approximate: a `content-visibility: auto` element
with no child element that has a box (text only) is treated as skipped when it is more than
half a viewport away from the visible area, which is Chrome's rule.

**Cost of the closed-root check.** A `testId` find on a large page costs about 120 ms instead of
about 15 ms, because of the whole-DOM `DOM.describeNode` that keeps it exact. That is still
over ten times faster than a full snapshot (about 1.4 s on 8,000 nodes). `css` and `xpath`
finds do not pay it.

Median latency, headless Chrome 153 on a 2-core Linux container (`pnpm --filter
@prismtest/web bench`, 30 iterations):

| Call | 406 nodes, before | after | 8,006 nodes, before | after |
| --- | --- | --- | --- | --- |
| `find(css)` | 47.4 ms | 4.8 ms | 1560 ms | 57.2 ms (2,001 matches) |
| `find(css)`, `filter.enabled` | 46.3 ms | 6.0 ms | 1767 ms | 49.7 ms |
| `find(testId)` | 37.7 ms | 13.0 ms | 1446 ms | 116.3 ms |
| `find(testId)` + `tap(node)` | 47.2 ms | 17.0 ms | 1416 ms | 123.7 ms |
| `find(css)` + `tap(node)` | 44.1 ms | 16.7 ms | 1407 ms | 33.3 ms |
| `tap(testId locator)` | 50.0 ms | 17.2 ms | 1378 ms | 127.5 ms |
| `tree()` | 39–52 ms | 44–54 ms (unchanged) | 1344–1649 ms | 1595–1771 ms (unchanged) |

`testId` rows include the closed-shadow-root check above.

Follow-ups for `find`:

- An incremental closed-root check, so that `testId` on large pages no longer pays the
  whole-DOM `describeNode` (about 90 ms on 8,000 nodes): hook `attachShadow` with
  `Page.addScriptToEvaluateOnNewDocument` to record closed roots as they are attached, plus a
  `MutationObserver` over added subtrees for declarative ones (`template[shadowrootmode]`).
  Needs care because the hook runs in the page's world.
- The walk calls `MutationObserver.observe` once per open shadow root it meets, on every
  find. That is cheap for a few roots but grows with pages built from many shadow hosts;
  measure on such a page, and observe shadow roots lazily if it shows.

A tap costs one or two 16.7 ms frames: input events are delivered on the next frame, so a
short `find` before it often fits in the same frame.

## Scripts

- `pnpm --filter @prismtest/web test`: unit tests (recorded CDP fixtures, fake transport) and
  the real-browser integration test, which is skipped with a message when no browser is found.
- `pnpm --filter @prismtest/web bench`: action latency against a local browser (after `build`).
- `node packages/web/scripts/record-fixture.mjs`: re-records `src/fixtures/fixture-page.cdp.json`
  from `scripts/fixture-page.html` (after `build`).
