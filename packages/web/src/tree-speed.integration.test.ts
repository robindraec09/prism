/**
 * Real-browser checks for the faster `tree()` capture (P0-06c): `tree()` captures without DOM
 * rects and reads the scroll sizes of the few elements that can scroll, and must give exactly
 * the snapshot the previous capture (DOM rects of every node) gave. Also checks that content a
 * closed `<details>` or `content-visibility: hidden` skips has no box in `tree()`, even after it
 * was rendered once, as in `find`. Skipped without a browser, like the other integration tests.
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ContextId, DriverSession, UiNode, UiSnapshot } from '@prismtest/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { CdpConnection } from './cdp/connection.js';
import { chromium } from './driver.js';
import { findChromium } from './launcher.js';
import { buildSnapshot, type CdpAxNode, type CdpCaptureSnapshot, type Viewport } from './tree.js';

const browserPath = findChromium().path;

const SCROLLERS = `<!doctype html><html style="overflow-y: scroll"><title>Scrollers</title>
<style>
  body { margin: 0; }
  .box { width: 120px; height: 40px; }
  .spacer { height: 2000px; }
</style>
<div class="box" style="overflow: auto" data-testid="auto-overflowing"><p>1</p><p>2</p><p>3</p></div>
<div class="box" style="overflow: auto" data-testid="auto-fits">fits</div>
<div class="box" style="overflow-x: scroll; white-space: nowrap" data-testid="x-scroll">${'wide '.repeat(60)}</div>
<div class="box" style="overflow-y: overlay" data-testid="overlay"><p>1</p><p>2</p><p>3</p></div>
<div class="box" style="overflow: hidden" data-testid="hidden"><p>1</p><p>2</p><p>3</p></div>
<div class="box" style="overflow: auto; display: none" data-testid="not-rendered"><p>1</p><p>2</p></div>
<div class="box" style="overflow: auto; visibility: hidden" data-testid="invisible"><p>1</p><p>2</p><p>3</p></div>
<textarea data-testid="textarea" rows="2">${'line\\n'.repeat(20)}</textarea>
<select multiple size="2" data-testid="listbox"><option>a</option><option>b</option><option>c</option><option>d</option></select>
<div id="open-host"></div><div id="closed-host"></div>
<div style="content-visibility: hidden"><div class="box" style="overflow: auto"><p>1</p><p>2</p><p>3</p></div></div>
<div class="spacer"></div>
<script>
  const inner = '<div style="width: 80px; height: 30px; overflow: auto" data-testid="in-shadow"><p>1</p><p>2</p><p>3</p></div>';
  document.getElementById('open-host').attachShadow({ mode: 'open' }).innerHTML = inner;
  document.getElementById('closed-host').attachShadow({ mode: 'closed' }).innerHTML = inner;
</script>`;

const LARGE = `<!doctype html><title>Large</title><ul>${Array.from(
  { length: 2000 },
  (_, i) =>
    `<li data-testid="row-${i}">Row ${i} <a href="#${i}">open</a> <span>t</span> <button>x</button></li>`,
).join('')}</ul>`;

const SKIPPED = `<!doctype html><title>Skipped</title>
<details id="d"><summary>More</summary><p data-testid="in-details">details body</p>text in details</details>
<div id="cv" style="content-visibility: hidden; contain-intrinsic-size: 200px 40px" data-testid="cv-host">cv text<p data-testid="in-cv">cv body</p></div>
<div id="uf" hidden="until-found"><p data-testid="in-uf">until found</p></div>`;

const PAGES: Record<string, string> = {
  '/scrollers': SCROLLERS,
  '/large': LARGE,
  '/skipped': SKIPPED,
  '/fixture': readFileSync(new URL('../scripts/fixture-page.html', import.meta.url), 'utf8'),
};

/** The snapshot without the fields that differ between any two captures. */
function comparable(snapshot: UiSnapshot): unknown {
  const { snapshotId: _id, capturedAt: _at, ...rest } = snapshot;
  return rest;
}

function byTestId(root: UiNode, testId: string): UiNode | undefined {
  if (root.testId === testId) return root;
  for (const child of root.children) {
    const found = byTestId(child, testId);
    if (found !== undefined) return found;
  }
  return undefined;
}

describe.skipIf(browserPath === undefined)('tree() capture (real browser)', () => {
  let server: Server;
  let url: string;
  let session: DriverSession;
  let internals: {
    cdp: CdpConnection;
    sessionId: string;
    viewport(signal: AbortSignal): Promise<Viewport>;
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGES[req.url ?? '/'] ?? SCROLLERS);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    session = await chromium.launch({ headless: true });
    internals = session as unknown as typeof internals;
  }, 60_000);

  afterAll(async () => {
    await session?.close();
    await new Promise((resolve) => server?.close(resolve));
  });

  const send = <T>(method: string, params: object = {}): Promise<T> =>
    internals.cdp.send<T>(method, params, { sessionId: internals.sessionId });

  /** The capture tree() made before P0-06c: DOM rects of every node, three styles. */
  async function previousTree(maxNodes: number, context: ContextId): Promise<UiSnapshot> {
    const [dom, ax, viewport] = await Promise.all([
      send<CdpCaptureSnapshot>('DOMSnapshot.captureSnapshot', {
        computedStyles: ['visibility', 'overflow-x', 'overflow-y'],
        includeDOMRects: true,
      }),
      send<{ nodes: CdpAxNode[] }>('Accessibility.getFullAXTree'),
      internals.viewport(new AbortController().signal),
    ]);
    const built = buildSnapshot({
      dom,
      ax: ax.nodes,
      viewport,
      snapshotId: 'x',
      capturedAt: 'x',
      context,
      testIdAttribute: 'data-testid',
      maxNodes,
      includeRaw: true,
    });
    if (built === undefined) throw new Error('no snapshot');
    return built.snapshot;
  }

  it('gives exactly the snapshot of the capture with DOM rects', async () => {
    for (const page of ['/scrollers', '/fixture', '/large']) {
      await session.navigate?.(`${url}${page}`);
      await send('Runtime.evaluate', { expression: 'scrollTo(0, 40)' });
      for (const maxNodes of [100_000, 5000]) {
        const now = await session.tree({ maxNodes, include: { raw: true } });
        const before = await previousTree(maxNodes, now.root.context);
        expect({ page, maxNodes, snapshot: comparable(now) }).toEqual({
          page,
          maxNodes,
          snapshot: comparable(before),
        });
      }
    }
    // The page has real scroll containers, so the comparison covers both answers.
    await session.navigate?.(`${url}/scrollers`);
    const snapshot = await session.tree({ maxNodes: 100_000 });
    const scrollable = (id: string) => byTestId(snapshot.root, id)?.scrollable;
    expect(['auto-overflowing', 'x-scroll', 'overlay', 'textarea'].map(scrollable)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(['auto-fits', 'hidden', 'not-rendered'].map(scrollable)).toEqual([false, false, false]);
  }, 60_000);

  it('gives skipped content no box, even after it was rendered once, as find does', async () => {
    await session.navigate?.(`${url}/skipped`);
    const ids = ['in-details', 'in-cv', 'in-uf'];
    const check = async (shown: boolean) => {
      const snapshot = await session.tree();
      for (const id of ids) {
        const node = byTestId(snapshot.root, id);
        expect({ id, visible: node?.visible, hasText: (node?.text ?? '') !== '' }).toEqual({
          id,
          visible: shown,
          hasText: shown,
        });
        if (!shown) expect(node?.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });
        const found = await session.find?.({ kind: 'testId', value: id });
        const { id: _a, childCount: _b, ...fromFind } = found?.matches[0]?.node ?? { id: '' };
        const { id: _c, children: _d, ...fromTree } = node ?? { id: '', children: [] };
        expect({ id, ...fromFind }).toEqual({ id, ...fromTree });
      }
      const cvHost = byTestId(snapshot.root, 'cv-host');
      expect(cvHost?.visible).toBe(true);
    };
    await check(false);
    await send('Runtime.evaluate', {
      expression: `d.open = true; cv.style.contentVisibility = 'visible'; uf.hidden = false;`,
    });
    await check(true);
    // Closed again: Chrome keeps the old layout objects, which DOMSnapshot reports.
    await send('Runtime.evaluate', {
      expression: `d.open = false; cv.style.contentVisibility = 'hidden'; uf.hidden = 'until-found';`,
    });
    await check(false);
  }, 60_000);
});
