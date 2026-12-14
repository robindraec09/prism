/**
 * Real-browser check for P0-27d: when Chrome's network service process dies while a page
 * loads, Chrome answers `Page.navigate` with `net::ERR_ABORTED` and starts a new service. The
 * driver tells that from other aborts and requests the page once more. The test kills the
 * service itself, while the server holds the first request, so the timing is deterministic.
 * Skipped without a browser, like `chromium.integration.test.ts` (which fails the run in CI
 * when no browser is found).
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { DriverSession } from '@prismtest/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { CdpConnection } from './cdp/connection.js';
import { chromium } from './driver.js';
import { findChromium } from './launcher.js';
import { NETWORK_SERVICE_RESTART_WARNING_CODE, networkServicePid } from './session.js';

const browserPath = findChromium().path;

describe.skipIf(browserPath === undefined)('navigate across a network service restart', () => {
  let server: Server;
  let base: string;
  let session: DriverSession;
  const held: ServerResponse[] = [];
  let firstRequest: () => void = () => undefined;
  const firstRequestSeen = new Promise<void>((resolve) => {
    firstRequest = resolve;
  });

  beforeAll(async () => {
    let requests = 0;
    server = createServer((req, res) => {
      if (req.url === '/held') {
        requests += 1;
        if (requests === 1) {
          // The first request waits until the test has killed the network service.
          held.push(res);
          firstRequest();
          return;
        }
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

  it('loads the page again, with a warning, when the service dies under the load', async () => {
    const cdp = (session as unknown as { cdp: CdpConnection }).cdp;
    const pid = networkServicePid(await cdp.send('SystemInfo.getProcessInfo', {}));
    // Chrome on Linux, macOS and Windows runs the network service in its own process.
    expect(typeof pid).toBe('number');
    const emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      const navigation = session.navigate?.(`${base}/held`);
      await firstRequestSeen;
      process.kill(pid as number, 'SIGKILL');
      await expect(navigation).resolves.toBeUndefined();
      const codes = emitWarning.mock.calls.map(
        (call) => (call[1] as { code?: string } | undefined)?.code,
      );
      expect(codes).toEqual([NETWORK_SERVICE_RESTART_WARNING_CODE]);
    } finally {
      emitWarning.mockRestore();
    }
    const found = await session.find?.({ kind: 'testId', value: 'loaded' });
    expect(found?.matches).toHaveLength(1);
    const after = networkServicePid(await cdp.send('SystemInfo.getProcessInfo', {}));
    expect(after).not.toBe(pid);
  }, 30_000);
});
