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
| `find` | `css` (`DOM.querySelectorAll`) and `xpath` (`document.evaluate`) in the browser, `testId` on the snapshot, all optionally below a `scope` node; other kinds answer `unsupported` so core's locator engine (P0-04) matches them on `tree()` |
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
- `find` and `tree` fetch the whole accessibility tree each time; on a 400-node page that is
  about 40 ms.

## Scripts

- `pnpm --filter @prismtest/web test`: unit tests (recorded CDP fixtures, fake transport) and
  the real-browser integration test, which is skipped with a message when no browser is found.
- `pnpm --filter @prismtest/web bench`: action latency against a local browser (after `build`).
- `node packages/web/scripts/record-fixture.mjs`: re-records `src/fixtures/fixture-page.cdp.json`
  from `scripts/fixture-page.html` (after `build`).
