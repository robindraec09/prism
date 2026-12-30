/**
 * Integration tests against a real Firefox over WebDriver BiDi (WEB-2, P1-21). They use the
 * Firefox that `findFirefox()` finds ($PRISM_FIREFOX_PATH, else a standard install location).
 * Without one they are skipped with a message, except in CI (`CI` set) or with
 * `PRISM_REQUIRE_BROWSER=1`, where a missing Firefox fails the run. GitHub's hosted runner
 * images (ubuntu, macOS, Windows) have Firefox installed (packages/web/README.md, "Firefox").
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';

import type { DriverSession, PrismError, SessionCookie } from '@prismtest/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { BidiConnection } from './bidi/connection.js';
import { WebSocketTransport } from './bidi/transport.js';
import { SHUTDOWN_WARNING_CODE } from './driver.js';
import { firefox } from './firefox-driver.js';
import { findFirefox, launchFirefoxProcess, waitForBidiAddress } from './firefox-launcher.js';
import type { FirefoxSession } from './firefox-session.js';
import { imageSize } from './image.js';
import {
  listWindowsProcesses,
  runWindowsProcessScript,
  windowsBrowserTreeRows,
} from './launcher.js';
import { web } from './web-driver.js';

const browserPath = findFirefox().path;
const browserRequired = Boolean(process.env['CI']) || process.env['PRISM_REQUIRE_BROWSER'] === '1';
if (browserPath === undefined && !browserRequired) {
  console.warn(
    '[@prismtest/web] Skipping Firefox integration tests: no Firefox found. Install it or set PRISM_FIREFOX_PATH.',
  );
}

describe.skipIf(browserPath !== undefined || !browserRequired)('Firefox availability', () => {
  it('finds Firefox, which CI and PRISM_REQUIRE_BROWSER=1 require', () => {
    throw new Error(
      `No Firefox found, and CI or PRISM_REQUIRE_BROWSER=1 requires one. Looked in: ${findFirefox().searched.join(', ')}. Set PRISM_FIREFOX_PATH.`,
    );
  });
});

/**
 * Processes of a process group that are still running (POSIX). Zombies do not count: in
 * containers whose PID 1 does not reap orphans, exited content processes stay as zombies.
 */
function liveProcessesInGroup(pgid: number): string[] {
  return execFileSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([, group, stat]) => group === String(pgid) && stat !== undefined && !stat.startsWith('Z'),
    )
    .map(([pid]) => pid ?? '');
}

/**
 * Windows only: what still names a closed Firefox's profile (or is a child of such a process),
 * from a fresh process listing, as one log line; ends what it finds. Firefox's browser process
 * has `-profile <dir>` on its command line.
 */
async function windowsLeftovers(label: string, profileDir: string): Promise<number[]> {
  const listing = await listWindowsProcesses({ timeoutMs: 30_000 });
  if (listing.processes === undefined) {
    console.log(`[firefox.integration] ${label}: could not list processes: ${listing.failure}`);
    return [];
  }
  const rows = windowsBrowserTreeRows(listing.processes, profileDir);
  console.log(
    `[firefox.integration] ${label}: ${String(rows.length)} processes left${rows.length === 0 ? '' : `: ${rows.map((r) => `${String(r.pid)} ${(r.commandLine ?? '?').slice(0, 160)}`).join(' | ')}`}`,
  );
  if (rows.length > 0) {
    await runWindowsProcessScript({ targets: rows, waitMs: 2_000, list: false, timeoutMs: 30_000 });
  }
  return rows.map((r) => r.pid);
}

/** Whether a promise has settled, after letting already-queued callbacks run. */
async function settled(promise: Promise<unknown> | undefined): Promise<boolean> {
  if (promise === undefined) return false;
  let done = false;
  void promise.then(
    () => (done = true),
    () => (done = true),
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  return done;
}

/** The page's text, read through the session's own BiDi connection (no `find` before P1-22). */
async function pageText(session: DriverSession, signal?: AbortSignal): Promise<string> {
  const inner = session as unknown as { bidi: BidiConnection; context: string };
  const answer = await inner.bidi.send<{ result?: { value?: unknown } }>(
    'script.evaluate',
    {
      expression: 'document.body ? document.body.textContent : ""',
      target: { context: inner.context, sandbox: 'prism-test' },
      awaitPromise: false,
    },
    signal === undefined ? {} : { signal },
  );
  return String(answer.result?.value ?? '');
}

const TEST_TIMEOUT_MS = 5_000;
const TEST_DEADLINE_MS = TEST_TIMEOUT_MS - 500;

describe.skipIf(browserPath === undefined)('Firefox over WebDriver BiDi (real browser)', () => {
  let server: Server;
  let url: string;
  let session: DriverSession;
  const hanging: ServerResponse[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = req.url ?? '/';
      if (path === '/hang') {
        hanging.push(res);
        return;
      }
      if (path === '/no-content' || path === '/reset-content') {
        res.writeHead(path === '/no-content' ? 204 : 205);
        res.end();
        return;
      }
      if (path === '/download') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="report.bin"',
        });
        res.end('report');
        return;
      }
      if (path === '/missing') {
        res.writeHead(404, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>Missing</title><p>Not here</p>');
        return;
      }
      if (path === '/set-cookie') {
        res.writeHead(200, {
          'content-type': 'text/html',
          'set-cookie': 'fromServer=srv-1; Path=/; HttpOnly; SameSite=Strict',
        });
        res.end('<!doctype html><title>Set</title><p>set</p>');
        return;
      }
      if (path.endsWith('/echo-cookies')) {
        res.writeHead(200, { 'content-type': 'text/html' });
        // Between brackets, so an empty header is visible.
        const cookie = String(req.headers.cookie ?? '').replace(/[<&]/g, '');
        res.end(`<!doctype html><title>Echo</title><p>[${cookie}]</p>`);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><title>Prism Firefox page</title><style>body{margin:0;background:#fff}#box{width:100px;height:50px;background:rgb(255,0,0)}</style></head><body><div id="box"></div><h1>Checkout</h1></body></html>',
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`;
    const started = performance.now();
    session = await firefox.launch({ headless: true });
    const launched = performance.now();
    await session.navigate?.(url);
    // Logged, so CI shows what a cold start costs and which Firefox ran.
    console.info(
      `[firefox.integration] ${String(browserPath)} ${String(session.info.device.browser?.version)}: launch took ${String(Math.round(launched - started))} ms, first navigate ${String(Math.round(performance.now() - launched))} ms`,
    );
  }, 90_000);

  let testCalls = new AbortController();
  let testDeadline = Date.now() + TEST_DEADLINE_MS;
  beforeEach(() => {
    testCalls = new AbortController();
    testDeadline = Date.now() + TEST_DEADLINE_MS;
  });
  afterEach(() => {
    testCalls.abort();
  });
  /** The running test's signal, and a budget of the time left until its deadline. */
  const call = (deadline = testDeadline): { signal: AbortSignal; timeoutMs: number } => ({
    signal: testCalls.signal,
    timeoutMs: Math.max(1, deadline - Date.now()),
  });

  afterAll(async () => {
    await session?.close();
    for (const res of hanging) res.destroy();
    await new Promise((resolve) => server?.close(resolve));
  });

  it('launches headless and describes the browser', () => {
    expect(session.info.platform).toBe('web');
    expect(session.info.device).toMatchObject({
      platform: 'web',
      model: 'desktop',
      emulator: false,
      screen: { width: 1280, height: 720, scale: 1, orientation: 'landscape' },
      browser: { name: 'firefox' },
    });
    expect(session.info.device.browser?.version).toMatch(/^\d+\.\d+/);
    expect([...session.capabilities]).toEqual(['idle.noImplicit']);
  });

  it('navigates and waits for the load event', async () => {
    await session.navigate?.(`${url}missing`, call());
    expect(await pageText(session, call().signal)).toContain('Not here');
    await session.navigate?.(url, call());
    expect(await pageText(session, call().signal)).toContain('Checkout');
  });

  it('treats HTTP error statuses, downloads and 204/205 responses as successful navigations', async () => {
    await session.navigate?.(url, call());
    for (const path of ['download', 'no-content', 'reset-content']) {
      await expect(session.navigate?.(`${url}${path}`, call())).resolves.toBeUndefined();
      // The page stayed in place.
      expect(await pageText(session, call().signal)).toContain('Checkout');
    }
    // The download went into the profile, never the user's Downloads folder.
    const profile = (session as FirefoxSession).browserProcess?.userDataDir ?? '';
    const downloads = join(profile, 'downloads');
    const deadline = Date.now() + 2_000;
    while (!existsSync(join(downloads, 'report.bin')) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(readdirSync(downloads)).toContain('report.bin');
  });

  it('reports an unreachable server as navigation-failed and a bad URL as invalid-request', async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const freePort = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));
    const refused = await session
      .navigate?.(`http://127.0.0.1:${String(freePort)}/`, call())
      .catch((e: unknown) => e);
    expect(refused).toMatchObject({
      code: 'navigation-failed',
      retryable: false,
      details: {
        url: `http://127.0.0.1:${String(freePort)}/`,
        errorText: 'NS_ERROR_CONNECTION_REFUSED',
      },
    });
    expect((refused as Error).message).toContain('server is running');
    const dns = await session
      .navigate?.('http://prism-test.invalid/', call())
      .catch((e: unknown) => e);
    expect(dns).toMatchObject({
      code: 'navigation-failed',
      details: { url: 'http://prism-test.invalid/', errorText: 'NS_ERROR_UNKNOWN_HOST' },
    });
    // Secrets in the URL never reach the message or details (§11 rule 9).
    const secret = await session
      .navigate?.(
        `http://ada:s3cret@127.0.0.1:${String(freePort)}/login?next=/cart&token=abc123`,
        call(),
      )
      .catch((e: unknown) => e);
    expect(secret).toMatchObject({
      code: 'navigation-failed',
      details: { url: `http://***@127.0.0.1:${String(freePort)}/login?next=/cart&token=***` },
    });
    expect(JSON.stringify((secret as PrismError).details)).not.toMatch(/s3cret|abc123/);
    expect((secret as Error).message).not.toMatch(/s3cret|abc123/);
    const invalid = await session
      .navigate?.('http://exa mple:abc/', call())
      .catch((e: unknown) => e);
    expect(invalid).toMatchObject({ code: 'invalid-request', retryable: false });
    const blocked = await session
      .navigate?.('http://ada:pw@127.0.0.1:1/?key=k1', call())
      .catch((e: unknown) => e);
    expect(blocked).toMatchObject({
      code: 'invalid-request',
      details: { url: 'http://***@127.0.0.1:1/?key=***' },
    });
    expect((blocked as Error).message).not.toMatch(/pw@|k1/);
    for (const other of ['foo://bar', 'mailto:ada@example.com', 'javascript:void(0)']) {
      const scheme = await session.navigate?.(other, call()).catch((e: unknown) => e);
      expect(scheme).toMatchObject({ code: 'invalid-request' });
    }
  });

  it('recovers at once after a navigation that timed out while the server hung', async () => {
    const started = Date.now();
    const err = await session
      .navigate?.(`${url}hang`, { ...call(), timeoutMs: 300 })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2_000);
    // The hung load was stopped, so it cannot replace the next page.
    await session.navigate?.(url, call());
    expect(await pageText(session, call().signal)).toContain('Checkout');
  });

  it('takes PNG and JPEG screenshots of the viewport or a region', async () => {
    await session.navigate?.(url, call());
    const png = await session.screenshot(call());
    expect(png).toMatchObject({ format: 'png', width: 1280, height: 720, scale: 1, rotation: 0 });
    expect(imageSize(png.data)).toEqual({ width: 1280, height: 720 });
    const jpeg = await session.screenshot({
      ...call(),
      format: 'jpeg',
      quality: 50,
      region: { x: 0, y: 0, width: 200, height: 100 },
    });
    expect(jpeg).toMatchObject({
      format: 'jpeg',
      width: 200,
      height: 100,
      region: { x: 0, y: 0, width: 200, height: 100 },
    });
    expect(jpeg.data[0]).toBe(0xff);
    await expect(
      session.screenshot({ ...call(), region: { x: 0, y: 0, width: 0, height: 10 } }),
    ).rejects.toMatchObject({ code: 'invalid-request' });
  });

  it('reads, sets and clears cookies over storage.*', async () => {
    const host = new URL(url).hostname; // 127.0.0.1
    await session.clearCookies?.(call());
    expect(await session.getCookies?.(call())).toEqual([]);
    try {
      await session.setCookies?.(
        [
          { name: 'sid', value: 'api-session-1', domain: host, httpOnly: true, sameSite: 'Lax' },
          { name: 'scoped', value: 'p', domain: host, path: '/scoped' },
          {
            name: 'far',
            value: 'f',
            domain: 'example.test',
            hostOnly: false,
            secure: true,
            sameSite: 'None',
            expires: Date.now() + 3_600_000,
          },
          // A domain cookie for localhost is stored host-only (Firefox refuses `.localhost`).
          { name: 'local', value: 'l', domain: 'localhost', hostOnly: false },
        ],
        call(),
      );
      const sent = async (): Promise<string[]> =>
        (/\[(.*)\]/.exec(await pageText(session, call().signal))?.[1] ?? '')
          .split('; ')
          .filter(Boolean);
      await session.navigate?.(`${url}echo-cookies`, call());
      expect(await sent()).toEqual(['sid=api-session-1']);
      await session.navigate?.(`${url}scoped/echo-cookies`, call());
      expect((await sent()).sort()).toEqual(['scoped=p', 'sid=api-session-1']);

      // A cookie the page's server set comes back with its attributes.
      await session.navigate?.(`${url}set-cookie`, call());
      const forPage = await session.getCookies?.({ ...call(), urls: [url] });
      expect(forPage?.map((c) => c.name).sort()).toEqual(['fromServer', 'sid']);
      expect(forPage?.find((c) => c.name === 'fromServer')).toEqual({
        name: 'fromServer',
        value: 'srv-1',
        domain: host,
        hostOnly: true,
        path: '/',
        secure: false,
        httpOnly: true,
        sameSite: 'Strict',
      });
      const far = (await session.getCookies?.({ ...call(), name: 'far' }))?.[0];
      expect(far).toMatchObject({ domain: 'example.test', hostOnly: false, secure: true });
      expect(far?.expires).toBeGreaterThan(Date.now());
      expect((await session.getCookies?.({ ...call(), name: 'local' }))?.[0]).toMatchObject({
        domain: 'localhost',
        hostOnly: true,
      });

      // All or nothing: a refused cookie leaves the store as it was (a cookie put back is
      // newer, so it is listed later: compare by name).
      const byName = (list: readonly SessionCookie[] | undefined): SessionCookie[] =>
        [...(list ?? [])].sort((a, b) => a.name.localeCompare(b.name));
      const before = byName(await session.getCookies?.(call()));
      const refused = await session
        .setCookies?.(
          [
            { name: 'sid', value: 'replaced', domain: host },
            { name: 'ok', value: '1', domain: host },
            { name: 'bad;name', value: 'x', domain: host },
          ],
          call(),
        )
        .catch((e: unknown) => e);
      expect(refused).toMatchObject({ code: 'invalid-request', details: { cookie: 'bad;name' } });
      expect((refused as Error).message).not.toContain('replaced');
      expect(byName(await session.getCookies?.(call()))).toEqual(before);

      // An expired cookie removes the stored one.
      await session.setCookies?.([{ name: 'sid', value: '', domain: host, expires: 1 }], call());
      expect((await session.getCookies?.({ ...call(), name: 'sid' }))?.length).toBe(0);

      // A filtered clear leaves the others.
      await session.clearCookies?.({ ...call(), domain: 'example.test' });
      expect((await session.getCookies?.(call()))?.map((c) => c.name).sort()).toEqual([
        'fromServer',
        'local',
        'scoped',
      ]);
    } finally {
      await session.clearCookies?.(call());
    }
    expect(await session.getCookies?.(call())).toEqual([]);
  });

  it('answers unsupported for tree and tap until parts 2 and 3', async () => {
    await expect(session.tree(call())).rejects.toMatchObject({ code: 'unsupported' });
    await expect(session.tap({ point: { x: 1, y: 1 } }, call())).rejects.toMatchObject({
      code: 'unsupported',
    });
  });

  it('serialises concurrent calls on one session', async () => {
    const order: string[] = [];
    await Promise.all([
      session.navigate?.(url, call()).then(() => order.push('navigate')),
      session.screenshot(call()).then(() => order.push('shot')),
      session.getCookies?.(call()).then(() => order.push('cookies')),
    ]);
    expect(order).toEqual(['navigate', 'shot', 'cookies']);
  });

  it('honours device scale factor and viewport options, through the web driver too', async () => {
    const hiDpi = await web.launch({
      browser: 'firefox',
      headless: true,
      viewport: { width: 400, height: 300 },
      deviceScaleFactor: 2,
    });
    try {
      expect(hiDpi.info.device.browser?.name).toBe('firefox');
      await hiDpi.navigate?.(url);
      expect(hiDpi.info.device.screen).toMatchObject({ width: 400, height: 300, scale: 2 });
      const shot = await hiDpi.screenshot();
      expect(shot).toMatchObject({ width: 800, height: 600, scale: 2 });
    } finally {
      await hiDpi.close();
    }
  }, 60_000);

  it('makes no connections of its own (telemetry, updates, remote settings), and applies prefs', async () => {
    // Every request Firefox makes goes to this proxy (set through the prefs option), which
    // records what it was asked for and answers nothing.
    const asked: string[] = [];
    const proxy = createNetServer((socket) => {
      socket.once('data', (data: Buffer) => {
        asked.push(data.toString('latin1').split('\r\n')[0] ?? '');
        socket.destroy();
      });
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const port = (proxy.address() as AddressInfo).port;
    const quiet = await firefox.launch({
      headless: true,
      prefs: {
        'network.proxy.type': 1,
        'network.proxy.http': '127.0.0.1',
        'network.proxy.http_port': port,
        'network.proxy.ssl': '127.0.0.1',
        'network.proxy.ssl_port': port,
        'network.proxy.no_proxies_on': '',
        'network.proxy.allow_hijacking_localhost': true,
      },
    });
    try {
      await quiet.navigate?.('data:text/html,<p>quiet</p>');
      // Start-up fetches (remote settings, updates) begin within a second or two.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      // The page's own request does go through the proxy, so the prefs were applied.
      await quiet.navigate?.('http://prism-proxy.test/').catch(() => undefined);
      expect(asked.filter((line) => !line.includes('prism-proxy.test'))).toEqual([]);
      expect(asked.some((line) => line.includes('prism-proxy.test'))).toBe(true);
    } finally {
      await quiet.close();
      await new Promise((resolve) => proxy.close(resolve));
    }
  }, 60_000);

  it('closes cleanly: no Firefox process and no profile left, later calls fail', async () => {
    const short = (await firefox.launch({ headless: true })) as FirefoxSession;
    const proc = short.browserProcess;
    const pid = proc?.pid ?? -1;
    expect(pid).toBeGreaterThan(0);
    expect(existsSync(proc?.userDataDir ?? '')).toBe(true);
    // A real page, so content processes run besides the browser.
    await short.navigate?.(url);
    if (process.platform !== 'win32') {
      expect(liveProcessesInGroup(pid).length).toBeGreaterThan(1);
    }
    const warnings: Error[] = [];
    const onWarning = (warning: Error): void => {
      if ((warning as NodeJS.ErrnoException).code === SHUTDOWN_WARNING_CODE) warnings.push(warning);
    };
    process.on('warning', onWarning);
    try {
      await short.close();
      if (process.platform !== 'win32') expect(liveProcessesInGroup(pid)).toEqual([]);
      expect(await settled(proc?.exited)).toBe(true);
      if (process.platform !== 'win32') expect(() => process.kill(pid, 0)).toThrow();
      expect(existsSync(proc?.userDataDir ?? '')).toBe(false);
      if (process.platform === 'win32') {
        expect(await windowsLeftovers('after a clean close', proc?.userDataDir ?? '')).toEqual([]);
      }
      await short.close();
    } finally {
      process.off('warning', onWarning);
    }
    expect(warnings).toEqual([]);
    await expect(short.screenshot()).rejects.toMatchObject({ code: 'session-not-found' });
  }, 60_000);

  it('kill() without browser.close waits until no process of Firefox is left', async () => {
    if (browserPath === undefined) throw new Error('unreachable: the suite needs Firefox');
    const browser = await launchFirefoxProcess({ executablePath: browserPath, headless: true });
    const pid = browser.pid ?? -1;
    const address = await waitForBidiAddress(browser, AbortSignal.timeout(30_000));
    const bidi = new BidiConnection(
      await WebSocketTransport.connect(`${address}/session`, AbortSignal.timeout(10_000)),
    );
    try {
      await bidi.send('session.new', { capabilities: {} }, { signal: AbortSignal.timeout(10_000) });
    } finally {
      bidi.close();
    }
    if (process.platform !== 'win32') {
      expect(liveProcessesInGroup(pid).length).toBeGreaterThan(1);
    }
    const outcome = await browser.kill(0);
    if (process.platform === 'win32') {
      console.log(`[firefox.integration] kill(0): ${String(browser.teardownReport())}`);
    }
    expect(outcome).toEqual({ cleared: true });
    if (process.platform !== 'win32') expect(liveProcessesInGroup(pid)).toEqual([]);
    else expect(await windowsLeftovers('after a kill', browser.userDataDir)).toEqual([]);
    expect(await settled(browser.exited)).toBe(true);
    expect(existsSync(browser.userDataDir)).toBe(false);
    expect(await browser.kill(0)).toEqual({ cleared: true });
  }, 60_000);

  it('reports the browser going away as app-crashed', async () => {
    const doomed = (await firefox.launch({ headless: true })) as FirefoxSession;
    try {
      const pid = doomed.browserProcess?.pid ?? -1;
      if (process.platform === 'win32') execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)]);
      else process.kill(-pid, 'SIGKILL');
      const err = await doomed.screenshot({ timeoutMs: 10_000 }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'app-crashed' });
    } finally {
      await doomed.close();
    }
  }, 60_000);

  it('fails fast with a clear error when the executable does not exist', async () => {
    const err = await firefox
      .launch({ executablePath: '/nonexistent/firefox' })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'app-not-running' });
    expect((err as Error).message).toContain('/nonexistent/firefox');
  });
});
