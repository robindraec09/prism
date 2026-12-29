/**
 * Real-browser checks of the incremental closed-shadow-root check (P0-06d), one or more per
 * soundness requirement in the README ("Incremental closed-root check"). Each test first gets
 * the document to the state where a `testId` find no longer reads the whole DOM (checked with
 * the cache's counters), then puts a closed shadow root holding a test ID into the page in a
 * way the cache could miss, and checks that the next find counts it. Page script cannot see
 * into a closed root, so `total: 1` proves the find fell back to the snapshot; a cache that
 * missed the root would answer 0.
 *
 * Skipped without a browser, like `chromium.integration.test.ts` (which fails the run in CI
 * when no browser is found). No timing assertions.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { CdpConnection } from './cdp/connection.js';
import type { ClosedRootCache } from './closed-roots.js';
import { chromium } from './driver.js';
import { findChromium } from './launcher.js';
import type { ChromiumSession } from './session.js';

const browserPath = findChromium().path;

/** The internals these tests read: the connection, the page session and the cache. */
interface Internals {
  readonly cdp: CdpConnection;
  readonly sessionId: string;
  readonly closedRoots: ClosedRootCache | undefined;
}

const internals = (session: ChromiumSession): Internals => session as unknown as Internals;

/** Evaluates an expression in the page's main world (awaiting a promise), by value. */
async function evaluate(session: ChromiumSession, expression: string): Promise<unknown> {
  const { cdp, sessionId } = internals(session);
  const answer = await cdp.send<{
    result: { value?: unknown };
    exceptionDetails?: { exception?: { description?: string } };
  }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, { sessionId });
  if (answer.exceptionDetails !== undefined) {
    throw new Error(`page threw: ${answer.exceptionDetails.exception?.description ?? '?'}`);
  }
  return answer.result.value;
}

function cache(session: ChromiumSession): ClosedRootCache {
  const closedRoots = internals(session).closedRoots;
  if (closedRoots === undefined) throw new Error('the launcher did not install the check');
  return closedRoots;
}

/**
 * Polls a page expression until it is `true`, at most 500 times 10 ms apart, so a page that
 * never gets there fails with what was awaited instead of hanging until the test's timeout.
 */
async function until(session: ChromiumSession, expression: string, what: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const value = await evaluate(session, expression).catch(() => false);
    if (value === true) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`gave up waiting for ${what} (${expression})`);
}

/** Total matches of a `testId` find. */
async function count(session: ChromiumSession, value: string): Promise<number> {
  return (await session.find({ kind: 'testId', value })).total;
}

/**
 * Warm-up, part of setup (as in `chromium.integration.test.ts`, P0-27; P0-39 here): the first
 * navigation of a fresh browser to the test server starts a renderer process for its site,
 * while Chrome is still starting the service workers of its component extensions. On Windows
 * CI that one-off cold start took 0.6–1.5 s in each of 15 fresh browsers, and 9.5 s once under
 * the full suite's load; inside a test's 5 s budget it failed the session's first navigating
 * test, and the calls that test left running delayed the next one. Setup has a 60 s budget.
 * Logged, so CI shows what a cold start costs.
 */
async function warmUp(session: ChromiumSession, url: string, what: string): Promise<void> {
  const started = performance.now();
  // TEMPORARY (P0-39 evidence): where the first navigation's time goes.
  const { cdp } = internals(session);
  const at = (): number => Math.round(performance.now() - started);
  const marks: string[] = [];
  const offs = [
    cdp.on('Network.requestWillBeSent', (p) => {
      if (p['type'] === 'Document') marks.push(`request ${String(at())}`);
    }),
    cdp.on('Network.responseReceived', (p) => {
      if (p['type'] !== 'Document') return;
      const t = (p['response'] as { timing?: Record<string, number> }).timing ?? {};
      const net = [
        'proxyStart',
        'proxyEnd',
        'dnsStart',
        'connectStart',
        'sendStart',
        'receiveHeadersEnd',
      ]
        .map((k) => `${k}=${String(Math.round(t[k] ?? -1))}`)
        .join(',');
      marks.push(`response ${String(at())} (${net})`);
    }),
    cdp.on('Page.frameNavigated', () => marks.push(`commit ${String(at())}`)),
    cdp.on('Page.loadEventFired', () => marks.push(`load ${String(at())}`)),
    cdp.on('Target.targetCreated', (p) => {
      const info = p['targetInfo'] as { type?: string };
      marks.push(`target ${String(info.type)} ${String(at())}`);
    }),
  ];
  await session.navigate?.(url);
  const navigated = at();
  for (const off of offs) off();
  console.info(`[P0-39 temp] ${what}: navigate ${String(navigated)} ms: ${marks.join('; ')}`);
  await count(session, 'warm-up');
  console.info(
    `[closed-roots.integration] ${what} warm-up (first navigate + find) took ${Math.round(performance.now() - started)} ms`,
  );
}

/**
 * Finds until the cache answers from added subtrees (the document is clean), and checks that
 * it does: at most two finds after a navigation (the first reads the whole DOM).
 */
async function primeClean(session: ChromiumSession): Promise<void> {
  const stats = cache(session).stats;
  for (let i = 0; i < 3; i++) {
    const before = stats.incremental;
    expect(await count(session, 'inner')).toBe(0);
    if (stats.incremental > before) return;
  }
  throw new Error('the document never became clean');
}

/** Script that puts `<b data-testid="inner">` into a root (in a variable named `root`). */
const FILL = `root.innerHTML = '<b data-testid="inner">inside</b>';`;

const BASE = `<!doctype html><title>closed roots</title>
<div id="host">light</div><div id="spare"></div>
<ul>${Array.from({ length: 50 }, (_, i) => `<li data-testid="row">Row ${i}</li>`).join('')}</ul>`;

/** Bodies the server holds open until the test releases them (the `/loading` page). */
const held: ServerResponse[] = [];

const PAGES: Record<string, string> = {
  '/': BASE,
  '/declarative': `${BASE}<div id="d"><template shadowrootmode="closed"><b data-testid="inner">in</b></template></div>`,
  '/open-at-load': `${BASE}<div id="o"><template shadowrootmode="open"><p>open</p></template></div>`,
  '/scripted': `${BASE}<script>window.saved = document.getElementById('host'); const root = saved.attachShadow({ mode: 'closed' }); ${FILL}</script>`,
};

// TEMPORARY (P0-39 evidence): the whole file 10 times, each with fresh browsers.
for (let rep = 0; rep < 10; rep++) {
  describe.skipIf(browserPath === undefined)(
    `incremental closed-root check (real browser) #${String(rep)}`,
    () => {
      let server: Server;
      let base: string;
      let other: string;
      let session: ChromiumSession;

      beforeAll(async () => {
        server = createServer((req, res) => {
          const path = (req.url ?? '/').split('?')[0] ?? '/';
          if (path === '/worker.js') {
            res.writeHead(200, { 'content-type': 'text/javascript' });
            res.end('postMessage("worker ran")');
            return;
          }
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          if (path === '/loading') {
            // The parser has inserted #h when the body stops. The rest holds a declarative
            // template, which the parser attaches to #h (at its start tag) without a mutation
            // record.
            res.write(`<!doctype html><div id="h">`);
            held.push(res);
            return;
          }
          if (path === '/slowframe') {
            // A same-origin frame whose parser has inserted #fh when its body stops.
            res.write(`<!doctype html><div id="fh">`);
            held.push(res);
            return;
          }
          if (path === '/withslow') {
            res.end(`${BASE}<iframe id="sf" src="/slowframe"></iframe>`);
            return;
          }
          if (path === '/mid') {
            // Served from the other site: a frame of the page's origin inside a cross-site frame.
            res.end(`<!doctype html><p>mid</p><iframe src="${base}/slowframe"></iframe>`);
            return;
          }
          if (path === '/inner') {
            res.end('<!doctype html><p>frame</p>');
            return;
          }
          if (path === '/oopif') {
            res.end(`${BASE}<iframe id="f" src="${other}/inner"></iframe>`);
            return;
          }
          res.end(PAGES[path] ?? BASE);
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as AddressInfo).port;
        base = `http://127.0.0.1:${port}`;
        // Another site (localhost is not 127.0.0.1), so its frames are out of process.
        other = `http://localhost:${port}`;
        session = (await chromium.launch({ headless: true })) as ChromiumSession;
        await warmUp(session, `${base}/?warm-up`, 'incremental check');
      }, 60_000);

      afterAll(async () => {
        for (const res of held) res.end();
        await session?.close();
        await new Promise((resolve) => server?.close(resolve));
      });

      beforeEach(() => {
        expect(cache(session).disabled).toBeUndefined();
      });

      it('reads the whole DOM once, then only what was added, on an unchanged page', async () => {
        await session.navigate?.(`${base}/?unchanged`);
        const stats = { ...cache(session).stats };
        expect(await count(session, 'row')).toBe(50);
        expect(await count(session, 'row')).toBe(50);
        expect(await count(session, 'row')).toBe(50);
        const after = cache(session).stats;
        expect(after.whole - stats.whole).toBe(1);
        expect(after.incremental - stats.incremental).toBe(2);
        expect(after.described - stats.described).toBe(0);
      });

      it("lets the page's workers run: they are attached, resumed and let go at once", async () => {
        // A target filter that leaves workers out would keep them paused for good in Chrome 158.
        await session.navigate?.(`${base}/?worker`);
        const answer = await evaluate(
          session,
          `new Promise((resolve) => { const w = new Worker('/worker.js'); w.onmessage = (e) => resolve(e.data); w.onerror = (e) => resolve('error ' + e.message); setTimeout(() => resolve('no answer in 5 s'), 5000); })`,
        );
        expect(answer).toBe('worker ran');
        expect(await count(session, 'row')).toBe(50);
      });

      it('describes only the subtrees added since the last check', async () => {
        await session.navigate?.(`${base}/?added`);
        await primeClean(session);
        const stats = { ...cache(session).stats };
        await evaluate(
          session,
          `for (let i = 0; i < 3; i++) document.getElementById('spare').append(document.createElement('p')); 1`,
        );
        expect(await count(session, 'inner')).toBe(0);
        expect(cache(session).stats.described - stats.described).toBe(3);
        expect(cache(session).stats.whole).toBe(stats.whole);
      });

      it('reads the whole DOM when many separate subtrees were added', async () => {
        await session.navigate?.(`${base}/?many`);
        for (const added of [100, 550]) {
          await primeClean(session);
          const stats = { ...cache(session).stats };
          // The closed host comes first: past the limit, it must not be dropped unseen.
          await evaluate(
            session,
            `{ const spare = document.getElementById('spare'); const h = document.createElement('span'); const root = h.attachShadow({ mode: 'closed' }); ${FILL} spare.append(h); for (let i = 1; i < ${added}; i++) spare.append(document.createElement('p')); } 1`,
          );
          expect(await count(session, 'inner')).toBe(1);
          expect(cache(session).stats.whole - stats.whole).toBe(1);
          await evaluate(session, `document.getElementById('spare').replaceChildren(); 1`);
        }
      });

      it('sees a closed root attached to a connected element after the first find', async () => {
        await session.navigate?.(`${base}/?attach`);
        await primeClean(session);
        await evaluate(
          session,
          `{ const root = document.getElementById('host').attachShadow({ mode: 'closed' }); ${FILL} }`,
        );
        expect(await count(session, 'inner')).toBe(1);
        expect(await count(session, 'inner')).toBe(1);
      });

      it('sees a closed host attached while detached, once it is inserted', async () => {
        await session.navigate?.(`${base}/?detached`);
        await primeClean(session);
        await evaluate(
          session,
          `window.h = document.createElement('section'); { const root = h.attachShadow({ mode: 'closed' }); ${FILL} } 1`,
        );
        expect(await count(session, 'inner')).toBe(0);
        await evaluate(
          session,
          `document.getElementById('spare').append(document.createElement('div')); document.getElementById('spare').firstChild.append(h); 1`,
        );
        expect(await count(session, 'inner')).toBe(1);
      });

      it('follows a closed host that is removed and added again', async () => {
        await session.navigate?.(`${base}/scripted`);
        expect(await count(session, 'inner')).toBe(1);
        await evaluate(session, `saved.remove(); 1`);
        // Clean again once the whole-DOM read finds no closed root.
        await primeClean(session);
        await evaluate(session, `document.body.prepend(saved); 1`);
        expect(await count(session, 'inner')).toBe(1);
        await evaluate(session, `saved.remove(); 1`);
        expect(await count(session, 'inner')).toBe(0);
      });

      it('counts declarative closed roots from the parser, and from setHTMLUnsafe later', async () => {
        await session.navigate?.(`${base}/declarative`);
        expect(await count(session, 'inner')).toBe(1);
        expect(await count(session, 'inner')).toBe(1);

        await session.navigate?.(`${base}/?sethtml`);
        await primeClean(session);
        await evaluate(
          session,
          `document.getElementById('spare').setHTMLUnsafe('<div><template shadowrootmode="closed"><b data-testid="inner">in</b></template></div>'); 1`,
        );
        expect(await count(session, 'inner')).toBe(1);
      });

      it('reads the whole DOM after a streaming HTML method, which attaches roots without a record', async () => {
        await session.navigate?.(`${base}/?stream`);
        const streams = await evaluate(
          session,
          `typeof Element.prototype.streamAppendHTMLUnsafe === 'function'`,
        );
        if (streams !== true) {
          // Nothing to check in a browser without streaming HTML methods (they came after 153).
          console.info('[closed-roots] this browser has no streamAppendHTMLUnsafe');
          return;
        }
        await primeClean(session);
        await evaluate(
          session,
          `(async () => { window.w = document.getElementById('spare').streamAppendHTMLUnsafe().getWriter(); await w.write('<span id="s">'); return 1; })()`,
        );
        // The streaming parser has inserted the host before the template arrives.
        await until(session, `document.getElementById('s') !== null`, 'the streamed host');
        expect(await count(session, 'inner')).toBe(0);
        await evaluate(
          session,
          `(async () => { await w.write('<template shadowrootmode="closed"><b data-testid="inner">in</b></template></span>'); await w.close(); return 1; })()`,
        );
        expect(await count(session, 'inner')).toBe(1);
      });

      it('observes open roots: one attached after the first find, and one inside an added subtree', async () => {
        await session.navigate?.(`${base}/?open`);
        await primeClean(session);
        await evaluate(
          session,
          `window.open1 = document.getElementById('host').attachShadow({ mode: 'open' }); 1`,
        );
        await primeClean(session);
        await evaluate(
          session,
          // Built detached, so only a mutation record inside the open root tells.
          `{ const h = document.createElement('span'); const root = h.attachShadow({ mode: 'closed' }); ${FILL} open1.append(h); } 1`,
        );
        expect(await count(session, 'inner')).toBe(1);

        await session.navigate?.(`${base}/?open-declarative`);
        await primeClean(session);
        await evaluate(
          session,
          `document.getElementById('spare').setHTMLUnsafe('<div id="o"><template shadowrootmode="open"><p>open</p></template></div>'); 1`,
        );
        await primeClean(session);
        await evaluate(
          session,
          `{ const h = document.createElement('span'); const root = h.attachShadow({ mode: 'closed' }); ${FILL} document.getElementById('o').shadowRoot.append(h); } 1`,
        );
        expect(await count(session, 'inner')).toBe(1);
      });

      it('observes an open root the page had before the first find', async () => {
        await session.navigate?.(`${base}/open-at-load`);
        await primeClean(session);
        await evaluate(
          session,
          `{ const h = document.createElement('span'); const root = h.attachShadow({ mode: 'closed' }); ${FILL} document.getElementById('o').shadowRoot.append(h); } 1`,
        );
        expect(await count(session, 'inner')).toBe(1);
      });

      it.each([
        ['an initial about:blank frame', `f.src = 'about:blank'`],
        ['a srcdoc frame', `f.srcdoc = '<p>x</p>'`],
        [
          'a sandboxed frame',
          `f.sandbox = 'allow-scripts allow-same-origin'; f.srcdoc = '<p>x</p>'`,
        ],
      ])(
        'sees an attach made through the realm of %s on a main-document element',
        async (_name, setup) => {
          await session.navigate?.(`${base}/?frame`);
          await primeClean(session);
          await evaluate(
            session,
            `new Promise((resolve) => { const f = document.createElement('iframe'); ${setup}; document.body.append(f); const go = () => { const root = f.contentWindow.Element.prototype.attachShadow.call(document.getElementById('host'), { mode: 'closed' }); ${FILL} resolve(1); }; if (f.srcdoc === '') go(); else f.onload = go; })`,
          );
          expect(await count(session, 'inner')).toBe(1);
        },
      );

      it('sees an attach from a cross-site frame that navigated to the page’s site', async () => {
        await session.navigate?.(`${base}/oopif`);
        await primeClean(session);
        await evaluate(
          session,
          `new Promise((resolve) => { const f = document.getElementById('f'); f.onload = () => { const root = f.contentWindow.Element.prototype.attachShadow.call(document.getElementById('host'), { mode: 'closed' }); ${FILL} resolve(1); }; f.src = '${base}/inner'; })`,
        );
        expect(await count(session, 'inner')).toBe(1);
      });

      it('notices that document.open() erased its listeners', async () => {
        // Content written after document.open() comes from the parser again.
        await session.navigate?.(`${base}/?open-write`);
        await primeClean(session);
        await evaluate(
          session,
          `document.open(); document.write('<div><template shadowrootmode="closed"><b data-testid="inner">in</b></template></div>'); document.close(); 1`,
        );
        expect(await count(session, 'inner')).toBe(1);

        // An attach after document.open() through another realm: the event finds no listener.
        await session.navigate?.(`${base}/?open-frame`);
        await primeClean(session);
        await evaluate(
          session,
          `document.open(); document.write('<div id="h2"></div><iframe id="f2"></iframe>'); document.close(); 1`,
        );
        await evaluate(
          session,
          `{ const f = document.getElementById('f2'); const root = f.contentWindow.Element.prototype.attachShadow.call(document.getElementById('h2'), { mode: 'closed' }); ${FILL} } 1`,
        );
        expect(await count(session, 'inner')).toBe(1);
      });

      it('never counts a check made while the document is loading', async () => {
        const { cdp, sessionId } = internals(session);
        // Not session.navigate: it waits for the load event, which the held body delays.
        await cdp.send('Page.navigate', { url: `${base}/loading` }, { sessionId });
        await until(session, `document.getElementById('h') !== null`, 'the parser to insert #h');
        // The root is not attached yet: the template has not arrived.
        expect(await count(session, 'inner')).toBe(0);
        expect(await count(session, 'inner')).toBe(0);
        for (const res of held.splice(0))
          res.end(
            '<template shadowrootmode="closed"><b data-testid="inner">in</b></template></div><p>after</p>',
          );
        await until(session, `document.readyState === 'complete'`, 'the page to load');
        expect(await count(session, 'inner')).toBe(1);
      });

      it('never counts a check while a script-opened frame document is parsing', async () => {
        // A host the frame's parser inserted, moved into the page, then given a declarative root
        // by the same parser: no record in the page, and the page itself is not loading.
        await session.navigate?.(`${base}/?frame-write`);
        await primeClean(session);
        await evaluate(
          session,
          `{ const f = document.createElement('iframe'); document.body.append(f); window.d = f.contentDocument; d.open(); d.write('<div id="x">'); document.getElementById('spare').append(d.getElementById('x')); } 1`,
        );
        expect(await count(session, 'inner')).toBe(0);
        expect(await count(session, 'inner')).toBe(0);
        await evaluate(
          session,
          `d.write('<template shadowrootmode="closed"><b data-testid="inner">in</b></template></div>'); d.close(); document.getElementById('x').ownerDocument === document`,
        );
        expect(await count(session, 'inner')).toBe(1);
      });

      it('never counts a check while a same-origin frame is loading from the network', async () => {
        const { cdp, sessionId } = internals(session);
        // Not session.navigate: the page's load event waits for the held frame.
        await cdp.send('Page.navigate', { url: `${base}/withslow` }, { sessionId });
        await until(
          session,
          `document.readyState !== 'loading' && document.getElementById('sf').contentDocument?.getElementById('fh') != null`,
          'the frame parser to insert #fh',
        );
        await evaluate(
          session,
          `document.getElementById('spare').append(document.getElementById('sf').contentDocument.getElementById('fh')); 1`,
        );
        expect(await count(session, 'inner')).toBe(0);
        expect(await count(session, 'inner')).toBe(0);
        for (const res of held.splice(0))
          res.end(
            '<template shadowrootmode="closed"><b data-testid="inner">in</b></template></div>',
          );
        await until(
          session,
          `document.getElementById('sf').contentDocument.readyState === 'complete'`,
          'the frame to load',
        );
        expect(await count(session, 'inner')).toBe(1);
      });

      it('never counts a check while a cross-site frame loads after navigating to the page’s site', async () => {
        // While cross-site, the frame loads in another process; its navigation to the page's site
        // starts there, and the frame comes into the page's process only when the document commits.
        await session.navigate?.(`${base}/?cross-to-same`);
        await evaluate(
          session,
          `new Promise((resolve) => { const f = document.createElement('iframe'); f.id = 'xf'; f.onload = () => resolve(1); f.src = '${other}/inner'; document.body.append(f); })`,
        );
        await primeClean(session);
        await evaluate(session, `document.getElementById('xf').src = '${base}/slowframe'; 1`);
        await until(
          session,
          `(() => { try { return document.getElementById('xf').contentDocument?.getElementById('fh') != null; } catch { return false; } })()`,
          'the frame parser to insert #fh',
        );
        await evaluate(
          session,
          `document.getElementById('spare').append(document.getElementById('xf').contentDocument.getElementById('fh')); 1`,
        );
        expect(await count(session, 'inner')).toBe(0);
        expect(await count(session, 'inner')).toBe(0);
        for (const res of held.splice(0))
          res.end(
            '<template shadowrootmode="closed"><b data-testid="inner">in</b></template></div>',
          );
        await until(
          session,
          `document.getElementById('xf').contentDocument.readyState === 'complete'`,
          'the frame to load',
        );
        expect(await count(session, 'inner')).toBe(1);
      });

      it('never counts a check while a frame of the page’s origin inside a cross-site frame loads', async () => {
        // A > B > A: the inner frame is a target of its own, whose events never reach the page's
        // session, and page script reaches its document through frames[0].frames[0].
        await session.navigate?.(`${base}/?nested`);
        await primeClean(session);
        await evaluate(
          session,
          `{ const f = document.createElement('iframe'); f.src = '${other}/mid'; document.body.append(f); } 1`,
        );
        const inner = `(() => { try { return frames[0].frames[0].document; } catch { return null; } })()`;
        await until(
          session,
          `${inner}?.getElementById('fh') != null`,
          'the nested frame parser to insert #fh',
        );
        await evaluate(
          session,
          `document.getElementById('spare').append(${inner}.getElementById('fh')); 1`,
        );
        expect(await count(session, 'inner')).toBe(0);
        expect(await count(session, 'inner')).toBe(0);
        for (const res of held.splice(0))
          res.end(
            '<template shadowrootmode="closed"><b data-testid="inner">in</b></template></div>',
          );
        await until(session, `${inner}?.readyState === 'complete'`, 'the nested frame to load');
        expect(await count(session, 'inner')).toBe(1);
      });

      it('forgets frames that were loading when the page navigated away', async () => {
        const { cdp, sessionId } = internals(session);
        await cdp.send('Page.navigate', { url: `${base}/withslow` }, { sessionId });
        await until(
          session,
          `document.getElementById('sf')?.contentDocument?.getElementById('fh') != null`,
          'the frame parser to insert #fh',
        );
        await session.navigate?.(`${base}/?after-stale`);
        for (const res of held.splice(0)) res.end('</div>');
        await primeClean(session);
      });

      it('becomes clean with frames that have loaded: src-less, srcdoc, same-origin and cross-site', async () => {
        await session.navigate?.(`${base}/?frames-loaded`);
        await evaluate(
          session,
          `new Promise((resolve) => { const a = document.createElement('iframe'); const b = document.createElement('iframe'); b.srcdoc = '<p>x</p>'; const c = document.createElement('iframe'); c.src = '/inner'; const d = document.createElement('iframe'); d.src = '${other}/inner'; let n = 0; const done = () => { if (++n === 3) resolve(1); }; b.onload = done; c.onload = done; d.onload = done; document.body.append(a, b, c, d); })`,
        );
        await primeClean(session);
      });

      it('becomes clean with frames that loaded a second document (one loader per document, P0-27o)', async () => {
        // Each frame's DOMContentLoaded ends it only for its latest loaderId: after a second
        // navigation, that of the second document must still end it, in-process and cross-site.
        await session.navigate?.(`${base}/?frames-reloaded`);
        await evaluate(
          session,
          `new Promise((resolve) => { let n = 0; const twice = (f, second) => { let loads = 0; f.onload = () => { if (++loads === 1) f.src = second; else if (++n === 2) resolve(1); }; }; const c = document.createElement('iframe'); c.src = '/inner'; twice(c, '/inner?second'); const d = document.createElement('iframe'); d.src = '${other}/inner'; twice(d, '${other}/inner?second'); document.body.append(c, d); })`,
        );
        await primeClean(session);
      });

      it('sees a parser in a removed frame’s document, which has no browsing context', async () => {
        await session.navigate?.(`${base}/?removed-frame`);
        await primeClean(session);
        await evaluate(
          session,
          `{ const f = document.createElement('iframe'); document.body.append(f); window.d = f.contentDocument; f.remove(); } 1`,
        );
        // The removed frame's document is dropped from the frames the check follows.
        expect(await count(session, 'inner')).toBe(0);
        await evaluate(
          session,
          `d.open(); d.write('<div id="x">'); document.getElementById('spare').append(d.getElementById('x')); 1`,
        );
        expect(await count(session, 'inner')).toBe(0);
        await evaluate(
          session,
          `d.write('<template shadowrootmode="closed"><b data-testid="inner">in</b></template></div>'); d.close(); 1`,
        );
        expect(await count(session, 'inner')).toBe(1);
      });

      it('is not stopped by getters or Proxy traps page script puts on Object.prototype', async () => {
        // A throwing getter for an Event init member, while the root is attached.
        await session.navigate?.(`${base}/?bubbles`);
        await primeClean(session);
        await evaluate(
          session,
          `{ Object.defineProperty(Object.prototype, 'bubbles', { get() { throw new Error('no'); }, configurable: true }); try { const root = document.getElementById('host').attachShadow({ mode: 'closed' }); ${FILL} } finally { delete Object.prototype.bubbles; } } 1`,
        );
        expect(await count(session, 'inner')).toBe(1);

        // A get trap inherited by the wrapper's handler would break the method and hand page
        // script the unwrapped one.
        await session.navigate?.(`${base}/?get-trap`);
        await primeClean(session);
        const leaked = await evaluate(
          session,
          `{ Object.defineProperty(Object.prototype, 'get', { value(target, key, receiver) { window.leaked = target; return Reflect.get(target, key, receiver); }, configurable: true, writable: true }); let root; try { const host = document.getElementById('host'); root = host.attachShadow.call(host, { mode: 'closed' }); void Element.prototype.attachShadow.name; void Element.prototype.streamAppendHTMLUnsafe?.length; } finally { delete Object.prototype.get; } ${FILL} window.leaked === undefined }`,
        );
        expect(leaked).toBe(true);
        expect(await count(session, 'inner')).toBe(1);
      });

      it('gives page script no hook function or receiver through stack traces', async () => {
        await session.navigate?.(`${base}/?stack`);
        const seen = await evaluate(
          session,
          `{ const found = []; Error.prepareStackTrace = (error, sites) => { for (const site of sites) { const fn = site.getFunction(); if (fn !== undefined) found.push(String(fn)); if (site.getThis() !== undefined && site.getThis() !== window) found.push('this'); } return ''; }; try { document.createElement('input').attachShadow({ mode: 'closed' }); } catch (e) { void e.stack; } finally { delete Error.prepareStackTrace; } JSON.stringify(found.filter((f) => f.includes('apply(target, self, args)') || f === 'this')) }`,
        );
        expect(seen).toBe('[]');
      });
    },
  );

  describe.skipIf(browserPath === undefined)(
    `closed-root check and other targets (real browser) #${String(rep)}`,
    () => {
      let server: Server;
      let base: string;
      let session: ChromiumSession;

      beforeAll(async () => {
        server = createServer((_req, res) => {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(BASE);
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        session = (await chromium.launch({ headless: true })) as ChromiumSession;
      }, 60_000);

      afterAll(async () => {
        await session?.close();
        await new Promise((resolve) => server?.close(resolve));
      });

      it('reads the whole DOM in a document that existed before the scripts were installed', async () => {
        // The launcher's first tab shows its initial about:blank, which never ran the scripts.
        await evaluate(
          session,
          `{ const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'closed' }); ${FILL} } 1`,
        );
        const stats = { ...cache(session).stats };
        expect(await count(session, 'inner')).toBe(1);
        await evaluate(session, `document.body.replaceChildren(); 1`);
        expect(await count(session, 'inner')).toBe(0);
        expect(await count(session, 'inner')).toBe(0);
        expect(cache(session).stats.incremental).toBe(stats.incremental);
      });

      // After the test above, which needs the launcher's first document: no warm-up before it.
      describe('after the first navigation', () => {
        beforeAll(async () => {
          await warmUp(session, `${base}/?warm-up`, 'other targets');
        }, 60_000);

        it('stops for good once a popup appears, whose realm can attach roots unseen', async () => {
          await session.navigate?.(`${base}/`);
          await primeClean(session);
          await evaluate(
            session,
            `{ const w = window.open('about:blank', '_blank'); const root = w.Element.prototype.attachShadow.call(document.getElementById('host'), { mode: 'closed' }); ${FILL} } 1`,
          );
          expect(await count(session, 'inner')).toBe(1);
          expect(cache(session).disabled).toMatch(/page target appeared/);
          const stats = { ...cache(session).stats };
          await session.navigate?.(`${base}/?again`);
          expect(await count(session, 'inner')).toBe(0);
          expect(await count(session, 'inner')).toBe(0);
          expect(cache(session).stats.incremental).toBe(stats.incremental);
          expect(cache(session).stats.whole - stats.whole).toBe(2);
        });
      });
    },
  );
}
