/**
 * Loads every page of the reference web app in Chromium with no internet: every host but the two
 * local origins fails to resolve. Each page must finish its script (`data-ready`), render every
 * test ID its README table marks `yes` and have, but not render, every one marked `hidden`. Uses the browser `findChromium()` finds; without one the
 * test is skipped with a message, except in CI (`CI` set) or with `PRISM_REQUIRE_BROWSER=1`.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { DriverSession, MatchedNode, ResolvedLocator } from '@prismtest/core';
import { chromium, findChromium } from '@prismtest/web';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readContract, sampleId } from './contract.js';
import { startReferenceWebApp, TEST_USER, type ReferenceWebApp } from './server.mjs';

const browserPath = findChromium().path;
const browserRequired = Boolean(process.env['CI']) || process.env['PRISM_REQUIRE_BROWSER'] === '1';
if (browserPath === undefined && !browserRequired) {
  console.warn(
    '[reference-web-app] Skipping the browser test: no Chrome, Chromium or Edge found. ' +
      'Install one or set PRISM_CHROMIUM_PATH.',
  );
}

/**
 * Offline: no proxy, and every host name except the two origins' resolves to nothing. IP
 * literals (127.0.0.1) need no resolving.
 */
const OFFLINE_ARGS = [
  '--no-proxy-server',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
];

describe.skipIf(browserPath === undefined && !browserRequired)(
  'reference web app in Chromium, offline',
  () => {
    let app: ReferenceWebApp;
    let session: DriverSession;

    beforeAll(async () => {
      if (browserPath === undefined) {
        throw new Error(
          `No Chrome, Chromium or Edge found, and CI or PRISM_REQUIRE_BROWSER=1 requires one. Looked in: ${findChromium().searched.join(', ')}.`,
        );
      }
      app = await startReferenceWebApp();
      session = await chromium.launch({ headless: true, args: OFFLINE_ARGS });
    }, 60_000);

    afterAll(async () => {
      await session?.close();
      await app?.close();
    });

    async function find(locator: ResolvedLocator): Promise<MatchedNode[]> {
      if (session.find === undefined) throw new Error('the Chromium driver must implement find');
      return (await session.find(locator, { timeoutMs: 10_000 })).matches.map((m) => m.node);
    }

    /** Finds until `locator` has a match whose text is `text` (when given), or 15 s pass. */
    async function waitFor(locator: ResolvedLocator, text?: string): Promise<MatchedNode> {
      const deadline = Date.now() + 15_000;
      let last: MatchedNode[] = [];
      while (Date.now() < deadline) {
        last = await find(locator);
        const hit = last.find((node) => text === undefined || node.text === text);
        if (hit !== undefined) return hit;
      }
      throw new Error(
        `no ${JSON.stringify(locator)}${text === undefined ? '' : ` with text ${text}`}; last: ${JSON.stringify(last.map((n) => n.text))}`,
      );
    }

    const testId = (value: string): ResolvedLocator => ({ kind: 'testId', value });

    it('signs in and shows the web app orders', async () => {
      await session.navigate?.(app.url('/orders.html'), { timeoutMs: 20_000 });
      await waitFor(testId('orders-status'), 'Not signed in');
      await session.navigate?.(app.url('/sign-in.html'), { timeoutMs: 20_000 });
      await session.tap({ locator: testId('sign-in') });
      await waitFor(testId('sign-in-error'), 'Enter your user name and password');
      await session.type?.({ locator: testId('username') }, TEST_USER.username);
      await session.type?.({ locator: testId('password') }, 'wrong');
      await session.tap({ locator: testId('sign-in') });
      await waitFor(testId('sign-in-error'), 'Wrong user name or password');
      await session.type?.({ locator: testId('password') }, TEST_USER.password, {
        mode: 'replace',
      });
      await session.tap({ locator: testId('sign-in') });
      await waitFor(testId('orders-status'), '3 orders');
      expect((await find(testId('order-item'))).map((n) => n.text)).toEqual([
        'Blue mug',
        'Notebook',
        'Desk lamp',
      ]);
      expect((await waitFor(testId('signed-in-user'))).text).toBe('Signed in as prism');
    }, 60_000);

    it('reads the orders from an API origin with CORS and credentials', async () => {
      const seen: (string | undefined)[] = [];
      const api = createServer((req, res) => {
        seen.push(req.headers.origin);
        const cors = {
          'access-control-allow-origin': req.headers.origin ?? '*',
          'access-control-allow-credentials': 'true',
          vary: 'Origin',
        };
        if (req.url !== '/me/orders') {
          res.writeHead(404, cors).end();
          return;
        }
        res.writeHead(200, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ items: [{ id: 'ord_1', sku: 'MUG-1', qty: 2, state: 'paid' }] }));
      });
      await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
      const apiOrigin = `http://127.0.0.1:${String((api.address() as AddressInfo).port)}`;
      const withApi = await startReferenceWebApp({ apiOrigin, ordersPath: '/me/orders' });
      try {
        await session.navigate?.(withApi.url('/orders.html', 'b'), { timeoutMs: 20_000 });
        await waitFor(testId('orders-status'), '1 order');
        const cells = await Promise.all(
          ['order-id', 'order-item', 'order-quantity', 'order-state'].map(async (id) => {
            return (await find(testId(id)))[0]?.text;
          }),
        );
        expect(cells).toEqual(['ord_1', 'MUG-1', '2', 'paid']);
        expect(await find(testId('order-ord_1'))).toHaveLength(1);
        expect((await waitFor(testId('orders-source'))).text).toBe('Source: API server');
        expect((await find(testId('new-order-form')))[0]?.visible).toBe(false);
        expect(seen).toEqual([withApi.originB]);
      } finally {
        await withApi.close();
        await new Promise((resolve) => api.close(resolve));
      }
    }, 60_000);

    const contract = readContract();

    it('cannot reach other hosts', async () => {
      // The resolver rule holds: a page on another host does not load.
      const failed = await session
        .navigate?.('http://example.com/', { timeoutMs: 20_000 })
        .catch((e: unknown) => e);
      expect(failed).toMatchObject({ code: 'navigation-failed' });
    }, 30_000);

    for (const [page, ids] of contract) {
      const checked = ids.filter(({ onLoad }) => onLoad !== 'later');
      for (const origin of ['a', 'b'] as const) {
        it(`${page} on origin ${origin.toUpperCase()} runs its script and renders its IDs`, async () => {
          await session.navigate?.(app.url(`/${page}`, origin), { timeoutMs: 20_000 });
          expect(await find({ kind: 'css', selector: 'html[data-ready="true"]' })).toHaveLength(1);
          // `yes`: at least one match is rendered; `hidden` and `empty`: it is there, but none is.
          const wrong: string[] = [];
          for (const { id, onLoad } of checked) {
            const nodes = await find({ kind: 'testId', value: sampleId(id) });
            const visible = nodes.filter((node) => node.visible).length;
            if (nodes.length === 0) wrong.push(`${id}: missing`);
            else if (onLoad === 'yes' && visible === 0) wrong.push(`${id}: not rendered`);
            else if (onLoad !== 'yes' && visible > 0) wrong.push(`${id}: rendered`);
          }
          expect(wrong, `${page}: README "On load" column`).toEqual([]);
          if (checked.some(({ id }) => id === 'origin')) {
            const [label] = await find({ kind: 'testId', value: 'origin' });
            expect(label?.text).toBe(origin.toUpperCase());
          }
        }, 60_000);
      }
    }
  },
);
