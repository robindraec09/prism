/* global console, process, URL */
// Records the CDP captures that src/tree.test.ts replays: DOMSnapshot.captureSnapshot and
// Accessibility.getFullAXTree for scripts/fixture-page.html, scrolled down and with the email
// field focused.
//
//   pnpm --filter @prismtest/web build && node packages/web/scripts/record-fixture.mjs
//
// Uses PRISM_CHROMIUM_PATH or a system Chrome. Re-run after changing the page or the
// captured styles, and review the snapshot test diff.
import { readFileSync, writeFileSync } from 'node:fs';

import { CdpConnection } from '../dist/cdp/connection.js';
import { findChromium, launchBrowserProcess } from '../dist/launcher.js';
import { SNAPSHOT_STYLES } from '../dist/tree.js';

const here = new URL('.', import.meta.url);
const html = readFileSync(new URL('fixture-page.html', here), 'utf8');
const { path } = findChromium();
if (path === undefined) throw new Error('No Chrome found; set PRISM_CHROMIUM_PATH.');

const browser = await launchBrowserProcess({
  executablePath: path,
  headless: true,
  noSandbox: process.getuid?.() === 0,
});
const cdp = new CdpConnection(browser.transport);
try {
  const { targetInfos } = await cdp.send('Target.getTargets');
  const page = targetInfos.find((t) => t.type === 'page');
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId: page.targetId,
    flatten: true,
  });
  const send = (method, params = {}) => cdp.send(method, params, { sessionId });
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: 800,
    height: 600,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await send('Page.navigate', { url: `data:text/html,${encodeURIComponent(html)}` });
  await send('Runtime.evaluate', {
    expression:
      "new Promise(r => document.readyState === 'complete' ? r() : addEventListener('load', () => r()))",
    awaitPromise: true,
  });
  await send('Runtime.evaluate', {
    expression: "window.scrollTo(0, 300); document.getElementById('email').focus()",
  });
  const dom = await send('DOMSnapshot.captureSnapshot', {
    computedStyles: [...SNAPSHOT_STYLES],
    includeDOMRects: true,
  });
  const { nodes } = await send('Accessibility.getFullAXTree');
  const metrics = await send('Page.getLayoutMetrics');
  const out = {
    note: 'Recorded by scripts/record-fixture.mjs from scripts/fixture-page.html. Do not edit by hand.',
    viewport: {
      width: 800,
      height: 600,
      clientWidth: metrics.cssLayoutViewport.clientWidth,
      clientHeight: metrics.cssLayoutViewport.clientHeight,
      scale: 1,
    },
    dom,
    ax: nodes,
  };
  writeFileSync(new URL('../src/fixtures/fixture-page.cdp.json', here), `${JSON.stringify(out)}\n`);
  console.log(`recorded ${dom.strings.length} strings, ${nodes.length} AX nodes`);
} finally {
  await cdp.send('Browser.close').catch(() => undefined);
  await browser.kill();
}
