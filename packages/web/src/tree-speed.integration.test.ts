/**
 * Real-browser checks for the faster `tree()` capture (P0-06c): `tree()` captures without DOM
 * rects and reads the scroll sizes of the few elements that can scroll, and must give exactly
 * the snapshot built from a capture with DOM rects of every node (the capture `tree()` used
 * before). Also checks that content a closed `<details>` or `content-visibility: hidden` skips
 * has no box in `tree()`, even after it was rendered once, as in `find`, and that a closed
 * `<details>` whose content is shown anyway keeps it. Skipped without a browser, like the other
 * integration tests.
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

/** A scroll container in a content-visibility: auto section far below the viewport. */
const CV_AUTO = `<!doctype html><title>Auto</title><style>body { margin: 0 }</style>
<div style="height: 3000px"></div>
<section id="far" style="content-visibility: auto; contain-intrinsic-size: auto 200px">
  <div data-testid="far-scroller" style="height: 40px; overflow: auto"><p>1</p><p>2</p><p>3</p></div>
</section>`;

/** More scroll containers than the driver reads one by one. */
const MANY = `<!doctype html><title>Many</title>${Array.from(
  { length: 300 },
  (_, i) =>
    `<div data-testid="s-${i}" style="height: 20px; overflow: auto"><p>${i}</p><p>more</p></div>`,
).join('')}`;

/** A page that breaks the built-ins a main-world script would use to measure. */
const HOSTILE = `<!doctype html><title>Hostile</title>
<div data-testid="scroller" style="height: 40px; overflow: auto"><p>1</p><p>2</p><p>3</p></div>
<script>
  for (const key of ['scrollWidth', 'scrollHeight', 'clientWidth', 'clientHeight']) {
    Object.defineProperty(Element.prototype, key, { get() { return 0; } });
  }
  Array.prototype.map = function () { return []; };
  Element.prototype.checkVisibility = function () { return false; };
</script>`;

/** Closed <details> whose content is shown anyway. */
const SHOWN = `<!doctype html><title>Shown</title><style>
  #always::details-content { content-visibility: visible; }
  #slow::details-content { transition: content-visibility 30s allow-discrete; }
</style>
<details id="always"><summary>Always</summary><p data-testid="always-body">always shown</p></details>
<details id="slow" open><summary>Slow</summary><p data-testid="slow-body">closing slowly</p></details>`;

const PAGES: Record<string, string> = {
  '/auto': CV_AUTO,
  '/many': MANY,
  '/hostile': HOSTILE,
  '/shown': SHOWN,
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

  it('matches the snapshot built from a capture with DOM rects of every node', async () => {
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

  /** tree() against the capture with DOM rects, on the page as it is now. */
  async function expectSameAsRects(label: string): Promise<UiSnapshot> {
    const now = await session.tree({ maxNodes: 100_000, include: { raw: true } });
    const before = await previousTree(100_000, now.root.context);
    expect({ label, snapshot: comparable(now) }).toEqual({ label, snapshot: comparable(before) });
    return now;
  }

  /**
   * Waits, frame by frame and for at most 10 s, until Chrome skips (or renders) the content of
   * the `content-visibility: auto` section, instead of guessing how long that takes.
   */
  async function skipState(skipped: boolean): Promise<void> {
    const { result, exceptionDetails } = await send<{
      result: { value?: unknown };
      exceptionDetails?: unknown;
    }>('Runtime.evaluate', {
      expression: `new Promise((resolve) => {
        const start = performance.now();
        const check = () => {
          const shown = far.firstElementChild.checkVisibility({ contentVisibilityAuto: true });
          if (shown !== ${String(skipped)}) resolve(true);
          else if (performance.now() - start > 10000) resolve(false);
          else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      })`,
      awaitPromise: true,
      returnByValue: true,
    });
    expect({ skipped, reached: exceptionDetails === undefined && result.value === true }).toEqual({
      skipped,
      reached: true,
    });
  }

  it('keeps scrollable for content-visibility: auto content rendered once, as its box', async () => {
    await session.navigate?.(`${url}/auto`);
    await send('Runtime.evaluate', { expression: 'far.scrollIntoView()' });
    await skipState(false);
    const near = await expectSameAsRects('in view');
    expect(byTestId(near.root, 'far-scroller')).toMatchObject({ visible: true, scrollable: true });
    await send('Runtime.evaluate', { expression: 'scrollTo(0, 0)' });
    await skipState(true);
    // Far away again: Chrome skips the section but DOMSnapshot keeps its old box, and
    // `scrollable` agrees with that box.
    const far = await expectSameAsRects('scrolled away');
    expect(byTestId(far.root, 'far-scroller')).toMatchObject({ visible: true, scrollable: true });
  }, 60_000);

  it('asks for DOM rects after a capture with many scroll containers, with the same snapshot', async () => {
    await session.navigate?.(`${url}/many`);
    const captures: unknown[] = [];
    const cdp = internals.cdp;
    const original = cdp.send.bind(cdp);
    cdp.send = ((method: string, params: Record<string, unknown>, ...rest: unknown[]) => {
      if (method === 'DOMSnapshot.captureSnapshot') captures.push(params['includeDOMRects']);
      return (original as (...args: unknown[]) => Promise<unknown>)(method, params, ...rest);
    }) as typeof cdp.send;
    try {
      const first = await expectSameAsRects('first');
      const second = await expectSameAsRects('second');
      // Each expectSameAsRects also makes one reference capture (with rects).
      expect(captures).toEqual([undefined, true, true, true]);
      expect(byTestId(first.root, 's-299')?.scrollable).toBe(true);
      expect(byTestId(second.root, 's-299')?.scrollable).toBe(true);
    } finally {
      cdp.send = original;
    }
  }, 60_000);

  it('measures in an isolated world, so page script that breaks built-ins changes nothing', async () => {
    await session.navigate?.(`${url}/hostile`);
    const snapshot = await expectSameAsRects('hostile');
    expect(byTestId(snapshot.root, 'scroller')?.scrollable).toBe(true);
  }, 60_000);

  it('keeps the content of a closed <details> that is shown anyway, as find does', async () => {
    await session.navigate?.(`${url}/shown`);
    const check = async (id: string) => {
      const snapshot = await session.tree();
      const node = byTestId(snapshot.root, id);
      expect({ id, visible: node?.visible, text: node?.text }).toMatchObject({ id, visible: true });
      expect(node?.text).not.toBeNull();
      const found = await session.find?.({ kind: 'testId', value: id });
      const { id: _a, childCount: _b, ...fromFind } = found?.matches[0]?.node ?? { id: '' };
      const { id: _c, children: _d, ...fromTree } = node ?? { id: '', children: [] };
      expect({ id, ...fromFind }).toEqual({ id, ...fromTree });
    };
    // ::details-content styled visible: closed, never opened, and shown.
    await check('always-body');
    // Closing with a 30 s discrete transition: closed, and still shown.
    await session.tree();
    await send('Runtime.evaluate', { expression: 'slow.open = false' });
    await check('slow-body');
  }, 60_000);
});
