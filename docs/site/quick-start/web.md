# Quick start: web UI

Test a web app in Chrome, Chromium or Edge. Prism talks to the browser over the Chrome DevTools Protocol with its own driver.

::: info Status
**Works today:** Chromium-family browsers (Chrome, Chromium, Edge), headless or headed. **Planned for phase 1:** Firefox over WebDriver BiDi, browser reuse across tests, traces and failure screenshots in reports. This page will grow into a full guide then.
:::

## 1. Point the config at your app

<<< @/examples/getting-started/prism.config.ts

Prism finds the browser in its standard install location. To use another one, set `PRISM_CHROMIUM_PATH`, or `executablePath` in `use`.

## 2. Write tests

<<< @/examples/web/cart.test.ts

### Locators

| Locator | Finds |
| --- | --- |
| `by.role('button', { name: 'Pay' })` | An element by its accessible role and name |
| `by.text('Welcome')`, `by.text(/welcome/i)` | An element by its visible text |
| `by.label('Email')` | A form field by its label |
| `by.testId('total')` | An element by its `data-testid` attribute |
| `by.css('.price')` | An element by a CSS selector (browser pages and WebViews only) |
| `by.platform({ web: ..., android: ..., ios: ... })` | A different locator per platform |

### Actions

`app.tap`, `doubleTap`, `longPress`, `hover`, `type`, `fill`, `clear`, `setValue`, `navigate`, `screenshot` and `close`. Every element action waits for its element to be visible, stable, enabled and not covered, up to `actionTimeoutMs` (10 s).

### Assertions

`expect(app.find(locator))` with `toBeVisible`, `toBeHidden`, `toBeEnabled`, `toHaveText`, `toHaveValue` and `toHaveCount`, each with `.not`. They retry until they pass or `expectTimeoutMs` (5 s) runs out.

## 3. Run

```sh
npx prism test
```

## Chromium options

Pass these in `use` or to `launch()`:

| Option | Default | What it does |
| --- | --- | --- |
| `headless` | `true` | Run without a window |
| `executablePath` | `PRISM_CHROMIUM_PATH`, else Chrome, Chromium or Edge | Browser to launch |
| `viewport` | `{ width: 1280, height: 720 }` | Viewport in CSS pixels; `null` keeps the window size |
| `deviceScaleFactor` | the browser's own | `devicePixelRatio` to emulate |
| `testIdAttribute` | `data-testid` | Attribute `by.testId` reads |
| `args` | | Extra browser flags |
| `noSandbox` | `true` only as root on Linux | Pass `--no-sandbox` |
