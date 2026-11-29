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
| `find` | `css` and `xpath` in the browser, `testId` on the snapshot; other kinds answer `unsupported` so core's locator engine (P0-04) matches them on `tree()` |
| `tap` | One-shot checks in the page (§9.2: off-screen, not-visible, zero-size, disabled, obscured via `elementFromPoint` through shadow roots, unstable), retargeting, staleness check (§7.2), then `Input.dispatchMouseEvent` |
| `type`, `pressKey` | `Input.dispatchKeyEvent` per character (`method: 'keys'`), `replace` selects the current value first |
| `navigate` | `Page.navigate`, waits for that navigation's `load` |
| `screenshot` | `Page.captureScreenshot` (PNG or JPEG, optional DIP region) |
| `waitForIdle`, `settle` | DOM quiet for `quietMs` (MutationObserver), up to `maxWaitMs` |
| `close` | `Browser.close`, then kills the process group and removes the profile |

Phase 0 limits: one tab, main frame only (iframes are leaf nodes), no dialogs, downloads or
network interception yet (WEB-4, WEB-5).

## Scripts

- `pnpm --filter @prismtest/web test`: unit tests (recorded CDP fixtures, fake transport) and
  the real-browser integration test, which is skipped with a message when no browser is found.
- `pnpm --filter @prismtest/web bench`: action latency against a local browser (after `build`).
- `node packages/web/scripts/record-fixture.mjs`: re-records `src/fixtures/fixture-page.cdp.json`
  from `scripts/fixture-page.html` (after `build`).
