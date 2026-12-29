/**
 * TEMPORARY diagnostic for P0-39 (to be removed before review): repeats the sequence of
 * "stops for good once a popup appears" in fresh browsers and logs each step's time and the
 * slow CDP round trips, so the Windows CI log shows where the time goes.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { CdpConnection } from './cdp/connection.js';
import type { ClosedRootCache } from './closed-roots.js';
import { chromium } from './driver.js';
import { findChromium } from './launcher.js';
import type { ChromiumSession } from './session.js';

const browserPath = findChromium().path;
interface Internals {
  readonly cdp: CdpConnection;
  readonly sessionId: string;
  readonly closedRoots: ClosedRootCache | undefined;
}
const internals = (session: ChromiumSession): Internals => session as unknown as Internals;
const FILL = `root.innerHTML = '<b data-testid="inner">inside</b>';`;
const BASE = `<!doctype html><title>closed roots</title>
<div id="host">light</div><div id="spare"></div>
<ul>${Array.from({ length: 50 }, (_, i) => `<li data-testid="row">Row ${i}</li>`).join('')}</ul>`;

describe.skipIf(browserPath === undefined)('P0-39 diagnostic', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(BASE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((resolve) => server?.close(resolve));
  });

  it('times the popup sequence', async () => {
    for (let run = 0; run < 15; run++) {
      const session = (await chromium.launch({ headless: true })) as ChromiumSession;
      const t0 = Date.now();
      const lines: string[] = [];
      const log = (s: string): void => {
        lines.push(`${String(Date.now() - t0)} ${s}`);
      };
      const c = internals(session).cdp as unknown as {
        transport: { send(m: string): void };
        dispatch(raw: string): void;
      };
      const sent = new Map<number, { at: number; method: string }>();
      const send = c.transport.send.bind(c.transport);
      c.transport.send = (m: string) => {
        const p = JSON.parse(m) as { id: number; method: string };
        sent.set(p.id, { at: Date.now(), method: p.method });
        send(m);
      };
      const dispatch = c.dispatch.bind(c);
      c.dispatch = (raw: string) => {
        const p = JSON.parse(raw) as { id?: number; method?: string; params?: unknown };
        if (p.id !== undefined) {
          const s = sent.get(p.id);
          if (s !== undefined && Date.now() - s.at > 100) {
            log(`slow ${s.method} ${String(Date.now() - s.at)} ms`);
          }
        } else if (p.method !== undefined && !p.method.startsWith('Network.')) {
          log(`event ${p.method} ${JSON.stringify(p.params).slice(0, 160)}`);
        }
        dispatch(raw);
      };
      const step = async (name: string, f: () => Promise<unknown>): Promise<void> => {
        const at = Date.now();
        log(`step ${name} start`);
        await f();
        log(`step ${name} took ${String(Date.now() - at)} ms`);
      };
      const evaluate = (expression: string): Promise<unknown> =>
        internals(session).cdp.send(
          'Runtime.evaluate',
          { expression, returnByValue: true, awaitPromise: true },
          { sessionId: internals(session).sessionId },
        );
      const count = async (): Promise<number> =>
        (await session.find({ kind: 'testId', value: 'inner' })).total;
      try {
        await step('first-tab attach', () =>
          evaluate(
            `{ const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'closed' }); ${FILL} } 1`,
          ),
        );
        await step('first-tab count', count);
        await step('first-tab clear', () => evaluate(`document.body.replaceChildren(); 1`));
        await step('first-tab count x2', async () => {
          await count();
          await count();
        });
        await step('navigate /', () => session.navigate?.(`${base}/`) ?? Promise.resolve());
        await step('prime count 1', count);
        await step('prime count 2', count);
        await step('prime count 3', count);
        await step('window.open', () =>
          evaluate(
            `{ const w = window.open('about:blank', '_blank'); const root = w.Element.prototype.attachShadow.call(document.getElementById('host'), { mode: 'closed' }); ${FILL} } 1`,
          ),
        );
        await step('count after popup', count);
        await step(
          'navigate ?again',
          () => session.navigate?.(`${base}/?again`) ?? Promise.resolve(),
        );
        await step('count again 1', count);
        await step('count again 2', count);
      } finally {
        console.log(
          `[P0-39] run ${String(run)}, ${String(Date.now() - t0)} ms\n${lines.join('\n')}`,
        );
        await session.close();
      }
    }
    expect(true).toBe(true);
  }, 300_000);
});
