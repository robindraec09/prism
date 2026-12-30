/**
 * Microsoft Edge on the Chromium driver (P1-14, WEB-1): `channel: 'msedge'` launches stable Edge
 * from its standard install location.
 *
 * Where Edge is not installed, the Edge tests are skipped with a message (never passed) and the
 * missing-browser error is tested instead. GitHub-hosted runner images ship Edge, so there (or
 * with `PRISM_REQUIRE_EDGE=1`) a missing Edge fails the run instead of skipping it.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { DriverSession } from '@prismtest/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { chromium } from './driver.js';
import { findChromium } from './launcher.js';

const edge = findChromium({ channel: 'msedge' });
/** Whether this machine must have Edge: a GitHub-hosted runner, or PRISM_REQUIRE_EDGE=1. */
const edgeRequired =
  process.env['PRISM_REQUIRE_EDGE'] === '1' ||
  (process.env['GITHUB_ACTIONS'] === 'true' &&
    process.env['RUNNER_ENVIRONMENT'] === 'github-hosted');
if (edge.path === undefined && !edgeRequired) {
  console.warn(
    `[@prismtest/web] Skipping the Microsoft Edge tests: no stable Edge found (looked in: ${edge.searched.join(', ')}). Install Microsoft Edge to run them.`,
  );
}

/** Loads with the User-Agent header the browser sent, so the test sees which browser it was. */
const PAGE = (userAgent: string): string => `<!doctype html><title>Edge</title>
<p data-testid="ua">${userAgent.replace(/[<&]/g, '')}</p>
<button data-testid="press" onclick="this.textContent = 'Pressed'">Press</button>`;

describe.skipIf(edge.path === undefined && !edgeRequired)(
  "Microsoft Edge (channel: 'msedge')",
  () => {
    let server: Server;
    let url: string;
    let session: DriverSession | undefined;

    beforeAll(async () => {
      server = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(PAGE(req.headers['user-agent'] ?? ''));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`;
    });

    afterAll(async () => {
      await session?.close();
      await new Promise((resolve) => server.close(resolve));
    });

    it('launches stable Edge headless, loads a page and taps in it', async () => {
      console.info(`[edge.integration] Edge found at ${String(edge.path)}`);
      session = await chromium.launch({
        channel: 'msedge',
        headless: true,
        args: ['--no-proxy-server'],
      });
      expect(session.info.device.browser?.name).toBe('msedge');
      console.info(`[edge.integration] Edge ${String(session.info.device.browser?.version)}`);
      await session.navigate?.(url, { timeoutMs: 30_000 });
      const ua = await session.find?.({ kind: 'testId', value: 'ua' }, { timeoutMs: 10_000 });
      // Edge names itself "Edg/<version>" in its user agent; Chrome and Chromium do not.
      expect(ua?.matches[0]?.node.text).toMatch(/\bEdg\/\d+/);
      await session.tap({ locator: { kind: 'testId', value: 'press' } }, { timeoutMs: 10_000 });
      const pressed = await session.find?.({ kind: 'testId', value: 'press' });
      expect(pressed?.matches[0]?.node.name).toBe('Pressed');
      await session.close();
      session = undefined;
    }, 90_000);
  },
);

describe.skipIf(edge.path !== undefined)('Microsoft Edge missing', () => {
  it("fails channel: 'msedge' with unsupported, naming every place it looked", async () => {
    const error = await chromium.launch({ channel: 'msedge', headless: true }).then(
      async (s) => {
        await s.close();
        return undefined;
      },
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      code: 'unsupported',
      message: expect.stringContaining("Microsoft Edge (channel 'msedge') was not found"),
      details: { feature: 'browser', channel: 'msedge', searched: edge.searched },
    });
  });
});
