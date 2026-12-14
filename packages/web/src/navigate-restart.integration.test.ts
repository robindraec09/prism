/**
 * Real-browser check for P0-27d: when Chrome's network service process dies while a page
 * loads, Chrome answers `Page.navigate` with `net::ERR_ABORTED` and starts a new service. The
 * driver still fails at once with `navigation-failed`, and says that the service restarted.
 * The test kills the service itself, while the server holds the request, so the timing is
 * deterministic. Skipped without a browser, like `chromium.integration.test.ts` (which fails
 * the run in CI when no browser is found).
 *
 * Chrome on Linux, macOS and Windows runs the network service in its own process. A Chrome
 * that runs it inside the browser process (for example with `--enable-features=
 * NetworkServiceInProcess`) has no process to kill, and this test fails rather than skips on
 * it, so such a browser is noticed.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { isPrismError, type DriverSession } from '@prismtest/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { CdpConnection } from './cdp/connection.js';
import { chromium } from './driver.js';
import { findChromium } from './launcher.js';
import { networkServicePid } from './session.js';

const browserPath = findChromium().path;

describe.skipIf(browserPath === undefined)('navigate across a network service restart', () => {
  let server: Server;
  let base: string;
  let session: DriverSession;
  const held: ServerResponse[] = [];
  let requestSeen: () => void = () => undefined;
  const heldRequest = new Promise<void>((resolve) => {
    requestSeen = resolve;
  });

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/held') {
        // Never answered: the test kills the network service while it waits.
        held.push(res);
        requestSeen();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Loaded</title><p data-testid="loaded">Loaded</p>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    session = await chromium.launch({ headless: true, args: ['--no-proxy-server'] });
  }, 60_000);

  afterAll(async () => {
    await session?.close();
    for (const res of held) res.destroy();
    await new Promise((resolve) => server?.close(resolve));
  });

  it('fails at once with navigation-failed, saying the service restarted', async () => {
    const cdp = (session as unknown as { cdp: CdpConnection }).cdp;
    const pid = networkServicePid(await cdp.send('SystemInfo.getProcessInfo', {}));
    expect(typeof pid).toBe('number');
    const navigation = session.navigate?.(`${base}/held`).then(
      () => undefined,
      (e: unknown) => e,
    );
    await heldRequest;
    const killedAt = Date.now();
    process.kill(pid as number, 'SIGKILL');
    const err = await navigation;
    // Fails fast: well inside navigate's 30 s budget, not by timing out.
    expect(Date.now() - killedAt).toBeLessThan(10_000);
    expect(isPrismError(err)).toBe(true);
    expect(err).toMatchObject({
      code: 'navigation-failed',
      retryable: false,
      details: { errorText: 'net::ERR_ABORTED', networkService: 'restarted' },
    });
    const message = (err as Error).message;
    expect(message).toMatch(
      /Chrome's network service was replaced around this navigation \(pid \d+ → /,
    );
    expect(message).toContain('server is running');

    // The tab stays usable: the next navigate loads, through the new service.
    await session.navigate?.(`${base}/page`);
    const found = await session.find?.({ kind: 'testId', value: 'loaded' });
    expect(found?.matches).toHaveLength(1);
    const after = networkServicePid(await cdp.send('SystemInfo.getProcessInfo', {}));
    expect(after).not.toBe(pid);
  }, 30_000);
});
