/**
 * Integration tests against a real Firefox (WEB-2, P1-21). They use the Firefox that
 * `findFirefox()` finds ($PRISM_FIREFOX_PATH, else a standard install location). Without one
 * they are skipped with a message, except in CI (`CI` set) or with `PRISM_REQUIRE_BROWSER=1` (the
 * switch the Chromium suites use too), where a missing Firefox fails the run.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';

import { isPrismError, launch, registerDriver, type DriverSession } from '@prismtest/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BidiConnection } from './bidi/connection.js';
import { WebSocketTransport } from './bidi/transport.js';
import { SHUTDOWN_WARNING_CODE } from './driver.js';
import { firefox } from './firefox.js';
import { findFirefox, launchFirefoxProcess } from './firefox-launcher.js';
import { CANCELLED_NAVIGATION_URL, type FirefoxSession } from './firefox-session.js';
import { imageSize } from './image.js';
import { listWindowsProcesses, windowsBrowserTreeRows } from './launcher.js';
import { web } from './web.js';

const firefoxPath = findFirefox().path;
const firefoxRequired = Boolean(process.env['CI']) || process.env['PRISM_REQUIRE_BROWSER'] === '1';
if (firefoxPath === undefined && !firefoxRequired) {
  console.warn(
    '[@prismtest/web] Skipping Firefox integration tests: no Firefox found. ' +
      'Install it or set PRISM_FIREFOX_PATH.',
  );
}

describe.skipIf(firefoxPath !== undefined || !firefoxRequired)('Firefox availability', () => {
  it('finds Firefox, which CI and PRISM_REQUIRE_BROWSER=1 require', () => {
    throw new Error(
      `No Firefox found, and CI or PRISM_REQUIRE_BROWSER=1 requires one. Looked in: ${findFirefox().searched.join(', ')}. Set PRISM_FIREFOX_PATH.`,
    );
  });
});

/**
 * Processes of a process group that are still running (POSIX). Zombies do not count: in
 * containers whose PID 1 does not reap orphans, exited children stay as zombies.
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

/** Windows: processes whose command line names the profile, from a fresh listing (logged). */
async function windowsLeftovers(label: string, userDataDir: string): Promise<number[]> {
  const listing = await listWindowsProcesses({ timeoutMs: 30_000 });
  if (listing.processes === undefined) {
    console.log(`[firefox.integration] ${label}: could not list processes: ${listing.failure}`);
    return [];
  }
  const rows = windowsBrowserTreeRows(listing.processes, userDataDir);
  console.log(
    `[firefox.integration] ${label}: ${String(rows.length)} processes still named the profile${rows.length === 0 ? '' : `: ${rows.map((r) => `${String(r.pid)} ${(r.commandLine ?? '?').slice(0, 160)}`).join(' | ')}`}`,
  );
  return rows.map((r) => r.pid);
}

/** Whether a promise has settled, after letting already-queued callbacks run. */
async function settled(promise: Promise<unknown> | undefined): Promise<boolean> {
  if (promise === undefined) return false;
  let done = false;
  void promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  return done;
}

const canRunHeaded =
  process.platform !== 'linux' || Boolean(process.env['DISPLAY'] ?? process.env['WAYLAND_DISPLAY']);

const PAGE = `<!doctype html><html><head><title>Prism Firefox page</title>
<style>body { margin: 0; background: rgb(0, 128, 255); }</style></head>
<body><h1>Checkout</h1><button data-testid="pay">Pay</button></body></html>`;

const SPECIAL: Record<string, { status: number; headers?: Record<string, string>; body?: string }> =
  {
    '/missing': {
      status: 404,
      headers: { 'content-type': 'text/html' },
      body: '<!doctype html><title>Missing</title><p>Not here</p>',
    },
    '/broken': { status: 500 },
    '/no-content': { status: 204 },
    '/reset-content': { status: 205 },
    '/download': {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="prism-firefox-download.bin"',
      },
      body: 'report',
    },
    '/set-cookie': {
      status: 200,
      headers: { 'content-type': 'text/html', 'set-cookie': 'srv=from-server; Path=/' },
      body: '<!doctype html><title>Cookie</title>',
    },
    '/polling': {
      status: 200,
      headers: { 'content-type': 'text/html' },
      body: `<!doctype html><title>Polling</title><script>setInterval(() => { fetch('/missing').catch(() => {}); }, 20);</script>`,
    },
  };

describe.skipIf(firefoxPath === undefined)('Firefox over WebDriver BiDi (real browser)', () => {
  let server: Server;
  let url: string;
  let session: FirefoxSession;
  const hanging: ServerResponse[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      if (path === '/hang') {
        hanging.push(res);
        return;
      }
      const special = SPECIAL[path];
      if (special !== undefined) {
        res.writeHead(special.status, special.headers);
        res.end(special.body);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`;
    session = (await firefox.launch({ headless: true })) as FirefoxSession;
  }, 60_000);

  afterAll(async () => {
    await session?.close();
    for (const res of hanging) res.destroy();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }, 30_000);

  it('launches headless and describes the browser', () => {
    expect(session.info.platform).toBe('web');
    expect(session.info.device.browser?.name).toBe('firefox');
    expect(session.info.device.browser?.version).toMatch(/^\d+\./);
    expect(session.info.device.screen).toMatchObject({ width: 1280, height: 720 });
    expect(session.capabilities.size).toBe(0);
  });

  it('navigates and takes PNG and JPEG screenshots of the viewport or a region', async () => {
    await session.navigate(url);
    const png = await session.screenshot();
    expect(png).toMatchObject({ format: 'png', width: 1280, height: 720, rotation: 0 });
    expect(imageSize(png.data)).toEqual({ width: 1280, height: 720 });
    const jpeg = await session.screenshot({ format: 'jpeg', quality: 50 });
    expect(jpeg.format).toBe('jpeg');
    expect([jpeg.data[0], jpeg.data[1]]).toEqual([0xff, 0xd8]);
    const region = await session.screenshot({ region: { x: 10, y: 20, width: 100, height: 50 } });
    expect(region).toMatchObject({ width: 100, height: 50 });
    await expect(
      session.screenshot({ region: { x: 0, y: 0, width: 0, height: 5 } }),
    ).rejects.toMatchObject({ code: 'invalid-request' });
  });

  it('treats HTTP error statuses, downloads and 204/205 responses as successful navigations', async () => {
    const downloads = join(process.env['HOME'] ?? process.env['USERPROFILE'] ?? '', 'Downloads');
    const before = existsSync(downloads) ? readdirSync(downloads) : [];
    for (const path of ['missing', 'broken', 'no-content', 'reset-content', 'download']) {
      await session.navigate(`${url}${path}`);
    }
    // Downloads are denied: nothing lands in the user's Downloads folder.
    const after = existsSync(downloads) ? readdirSync(downloads) : [];
    expect(after.filter((f) => f.startsWith('prism-firefox-download'))).toEqual(
      before.filter((f) => f.startsWith('prism-firefox-download')),
    );
  });

  it('reports an unreachable server as navigation-failed and a bad URL as invalid-request', async () => {
    // A port nothing listens on: bind one, then close it.
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    await expect(session.navigate(`http://127.0.0.1:${String(port)}/`)).rejects.toMatchObject({
      code: 'navigation-failed',
      details: { errorText: 'NS_ERROR_CONNECTION_REFUSED' },
    });
    await expect(session.navigate('http://127.0.0.1:6000/')).rejects.toMatchObject({
      code: 'invalid-request',
    });
    await expect(session.navigate('http://exa mple.com:99999/')).rejects.toMatchObject({
      code: 'invalid-request',
    });
    await expect(session.navigate('mailto:ada@example.com')).rejects.toMatchObject({
      code: 'invalid-request',
      details: { scheme: 'mailto' },
    });
    await session.navigate(url);
  });

  it('times out a navigation to a hung server and cancels its load, then navigates again at once', async () => {
    await session.navigate(url);
    const bidi = (session as unknown as { bidi: BidiConnection }).bidi;
    const context = (session as unknown as { context: string }).context;
    const page = async (): Promise<unknown> =>
      (
        await bidi.send<{ result?: { value?: unknown } }>('script.evaluate', {
          expression: "location.href + ' ' + document.title",
          target: { context },
          awaitPromise: false,
        })
      ).result?.value;
    const waiting = hanging.length;
    const err = await session.navigate(`${url}hang`, { timeoutMs: 1_000 }).catch((e: unknown) => e);
    expect(isPrismError(err) && err.code).toBe('timeout');
    expect(hanging.length).toBeGreaterThan(waiting);
    // The hung server answers late. The load was cancelled (the tab went to an empty page), so
    // the answer cannot replace the page the next call works on.
    for (const res of hanging.slice(waiting)) {
      if (res.destroyed) continue;
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>Late page</title><p>late</p>');
    }
    // A negative result: give a late load the time it would take to commit (a local server
    // answers in milliseconds).
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(await page()).toBe(`${CANCELLED_NAVIGATION_URL} `);
    expect((await session.screenshot()).width).toBe(1280);
    const started = performance.now();
    await session.navigate(url);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(await page()).toBe(`${url} Prism Firefox page`);
  });

  // TEMPORARY DIAGNOSTIC (to be removed): which BiDi command cancels a pending load in Firefox.
  it('DIAGNOSTIC: cancelling a pending load', async () => {
    const bidi = (session as unknown as { bidi: BidiConnection }).bidi;
    const context = (session as unknown as { context: string }).context;
    const log: string[] = [];
    const t0 = performance.now();
    const note = (line: string): void => {
      log.push(`${String(Math.round(performance.now() - t0)).padStart(6)} ${line}`);
    };
    const events = [
      'browsingContext.navigationStarted',
      'browsingContext.navigationAborted',
      'browsingContext.navigationFailed',
      'browsingContext.navigationCommitted',
      'browsingContext.load',
      'browsingContext.domContentLoaded',
      'network.beforeRequestSent',
      'network.fetchError',
    ];
    const offs = events.map((name) =>
      bidi.on(name, (params) => {
        const p = params as { url?: string; request?: { url?: string }; errorText?: string };
        note(`event ${name} ${p.url ?? p.request?.url ?? ''} ${p.errorText ?? ''}`);
      }),
    );
    const sub = await bidi
      .send<{ subscription?: string }>('session.subscribe', { events, contexts: [context] })
      .catch((e: unknown) => {
        note(`subscribe failed ${String(e)}`);
        return { subscription: undefined };
      });
    const page = async (): Promise<unknown> =>
      (
        await bidi.send<{ result?: { value?: unknown } }>('script.evaluate', {
          expression: "location.href + ' ' + document.title",
          target: { context },
          awaitPromise: false,
        })
      ).result?.value;
    const variants: Record<string, () => Promise<unknown>> = {
      'window.stop': () =>
        bidi.send('script.evaluate', {
          expression: 'window.stop()',
          target: { context },
          awaitPromise: false,
        }),
      'about:blank': () =>
        bidi.send('browsingContext.navigate', { context, url: 'about:blank', wait: 'none' }),
      'data:': () =>
        bidi.send('browsingContext.navigate', { context, url: 'data:text/html,', wait: 'none' }),
      'http same origin': () =>
        bidi.send('browsingContext.navigate', { context, url, wait: 'none' }),
      reload: () => bidi.send('browsingContext.reload', { context, wait: 'none' }),
      'location.replace data:': () =>
        bidi.send('script.evaluate', {
          expression: "location.replace('data:text/html,')",
          target: { context },
          awaitPromise: false,
        }),
      'none (control)': () => Promise.resolve('nothing sent'),
    };
    try {
      for (const [name, cancel] of Object.entries(variants)) {
        await session.navigate(url);
        note(`--- ${name}: start on ${String(await page())}`);
        const waiting = hanging.length;
        const first = bidi
          .send('browsingContext.navigate', { context, url: `${url}hang`, wait: 'complete' })
          .then(
            (r) => note(`hang navigate answered ${JSON.stringify(r)}`),
            (e: unknown) => note(`hang navigate failed ${String(e)}`),
          );
        await new Promise((resolve) => setTimeout(resolve, 700));
        note(`hang requests ${String(hanging.length - waiting)}`);
        await cancel().then(
          (r) => note(`${name} answered ${JSON.stringify(r)}`),
          (e: unknown) => note(`${name} failed ${String(e)}`),
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
        note(`after cancel: ${String(await page())}`);
        for (const res of hanging.slice(waiting)) {
          note(`release hang (destroyed ${String(res.destroyed)})`);
          if (res.destroyed) continue;
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<!doctype html><title>Late page</title><p>late</p>');
        }
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        note(`RESULT ${name}: ${String(await page())}`);
        await Promise.race([first, new Promise((resolve) => setTimeout(resolve, 500))]);
      }
    } finally {
      for (const off of offs) off();
      if (sub.subscription !== undefined) {
        await bidi.send('session.unsubscribe', { subscriptions: [sub.subscription] });
      }
      console.log(`[firefox.integration] DIAGNOSTIC\n${log.join('\n')}`);
    }
  }, 60_000);

  it('stops listening to network events when navigate returns', async () => {
    const bidi = (session as unknown as { bidi: BidiConnection }).bidi;
    let events = 0;
    const off = bidi.on('network.responseStarted', () => {
      events++;
    });
    try {
      await session.navigate(`${url}polling`);
      const seen = events;
      await new Promise((resolve) => setTimeout(resolve, 300));
      // The page fetches every 20 ms; no event arrives once navigate has unsubscribed.
      expect(events).toBe(seen);
    } finally {
      off();
      await session.navigate(url);
    }
  });

  it('reads, sets and clears cookies', async () => {
    await session.clearCookies();
    await session.navigate(`${url}set-cookie`);
    expect(await session.getCookies({ name: 'srv' })).toMatchObject([
      { name: 'srv', value: 'from-server', domain: '127.0.0.1', hostOnly: true, path: '/' },
    ]);
    const expires = Date.now() + 3_600_000;
    await session.setCookies([
      { name: 'host', value: 'h-value', domain: '127.0.0.1', httpOnly: true, sameSite: 'Strict' },
      { name: 'dom', value: 'd-value', domain: 'example.com', hostOnly: false, expires },
    ]);
    const all = await session.getCookies();
    expect(all.find((c) => c.name === 'host')).toMatchObject({
      domain: '127.0.0.1',
      hostOnly: true,
      httpOnly: true,
      sameSite: 'Strict',
    });
    const dom = all.find((c) => c.name === 'dom');
    expect(dom).toMatchObject({ domain: 'example.com', hostOnly: false });
    expect(Math.abs((dom?.expires ?? 0) - expires)).toBeLessThan(2_000);
    expect(await session.getCookies({ urls: [url] })).toHaveLength(2);
    // An expired cookie removes the stored one.
    await session.setCookies([{ name: 'host', value: 'x', domain: '127.0.0.1', expires: 0 }]);
    expect((await session.getCookies()).map((c) => c.name).sort()).toEqual(['dom', 'srv']);
    await session.clearCookies({ domain: 'example.com' });
    expect((await session.getCookies()).map((c) => c.name)).toEqual(['srv']);
    await session.clearCookies();
    expect(await session.getCookies()).toEqual([]);
  });

  it('sets a batch of cookies all or nothing', async () => {
    await session.clearCookies();
    await session.setCookies([{ name: 'keep', value: 'old', domain: '127.0.0.1' }]);
    const err = await session
      .setCookies([
        { name: 'keep', value: 'new', domain: '127.0.0.1' },
        { name: 'bad', value: 'a\u0001b', domain: '127.0.0.1' },
      ])
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid-request' });
    expect((err as Error).message).not.toContain('a\u0001b');
    expect(await session.getCookies()).toMatchObject([{ name: 'keep', value: 'old' }]);
    await session.clearCookies();
  });

  it('answers unsupported for tree and tap until they are implemented', async () => {
    await expect(session.tree()).rejects.toMatchObject({ code: 'unsupported' });
    await expect(session.tap({ point: { x: 1, y: 1 } } as never, {})).rejects.toMatchObject({
      code: 'unsupported',
    });
  });

  it('honours the viewport and device scale factor options', async () => {
    const hiDpi = await firefox.launch({
      headless: true,
      viewport: { width: 400, height: 300 },
      deviceScaleFactor: 2,
    });
    try {
      expect(hiDpi.info.device.screen).toMatchObject({ width: 400, height: 300, scale: 2 });
      await hiDpi.navigate?.(url);
      expect(await hiDpi.screenshot()).toMatchObject({ width: 800, height: 600, scale: 2 });
    } finally {
      await hiDpi.close();
    }
  }, 60_000);

  it('is the web driver with browser: firefox, also through core launch()', async () => {
    const restore = registerDriver('web', web);
    let app: Awaited<ReturnType<typeof launch>> | undefined;
    try {
      app = await launch({ platform: 'web', browser: 'firefox', headless: true });
      expect(app.info.device.browser?.name).toBe('firefox');
      await app.navigate(url);
    } finally {
      await app?.close();
      restore();
    }
    await expect(web.launch({ browser: 'firefox', noSandbox: true })).rejects.toMatchObject({
      code: 'invalid-request',
      details: { param: 'noSandbox' },
    });
  }, 60_000);

  it('closes cleanly: no browser process and no profile left, later calls fail', async () => {
    const short = (await firefox.launch({ headless: true })) as FirefoxSession;
    const proc = short.browserProcess;
    const pid = proc?.pid ?? -1;
    expect(pid).toBeGreaterThan(0);
    expect(existsSync(proc?.userDataDir ?? '')).toBe(true);
    await short.navigate(url);
    if (process.platform !== 'win32') {
      expect(liveProcessesInGroup(pid).length).toBeGreaterThan(1);
    } else {
      // The Windows listing finds Firefox's children (content processes) too, so the empty
      // listing after close() means something.
      expect(
        (await windowsLeftovers('before close', proc?.userDataDir ?? '')).length,
      ).toBeGreaterThan(1);
    }
    const warnings: Error[] = [];
    const onWarning = (warning: Error): void => {
      if ((warning as NodeJS.ErrnoException).code === SHUTDOWN_WARNING_CODE) warnings.push(warning);
    };
    process.on('warning', onWarning);
    try {
      await short.close();
      // Checked right after close() resolves, with no wait: close() itself waits until the
      // group is empty.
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
    await expect(short.navigate(url)).rejects.toMatchObject({ code: 'session-not-found' });
  }, 60_000);

  it('kill() without browser.close waits until no process of the browser is left', async () => {
    if (firefoxPath === undefined) throw new Error('unreachable: the suite needs Firefox');
    const browser = await launchFirefoxProcess({ executablePath: firefoxPath, headless: true });
    const pid = browser.pid ?? -1;
    // Wait until Firefox answers over BiDi with a page loaded, so its child processes run.
    const endpoint = await browser.transport.endpoint(AbortSignal.timeout(30_000));
    const bidi = new BidiConnection(
      await WebSocketTransport.connect(`${endpoint}/session`, AbortSignal.timeout(10_000)),
    );
    try {
      await bidi.send('session.new', { capabilities: {} });
      const { contexts } = await bidi.send<{ contexts: { context: string }[] }>(
        'browsingContext.getTree',
      );
      await bidi.send('browsingContext.navigate', {
        context: contexts[0]?.context,
        url,
        wait: 'complete',
      });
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
    if (process.platform !== 'win32') expect(() => process.kill(pid, 0)).toThrow();
    expect(existsSync(browser.userDataDir)).toBe(false);
    expect(await browser.kill(0)).toEqual({ cleared: true });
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
      // A negative result: start-up fetches (remote settings, updates, plugins) begin within a
      // second or two of the start.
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

  it('reports the browser going away as app-crashed', async () => {
    const doomed = (await firefox.launch({ headless: true })) as FirefoxSession;
    try {
      const pid = doomed.browserProcess?.pid ?? -1;
      expect(pid).toBeGreaterThan(0);
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)]);
      } else {
        process.kill(-pid, 'SIGKILL');
      }
      const err = await doomed.screenshot({ timeoutMs: 10_000 }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'app-crashed' });
      await expect(doomed.navigate(url)).rejects.toMatchObject({ code: 'app-crashed' });
    } finally {
      await doomed.close();
    }
  }, 60_000);

  it.skipIf(!canRunHeaded)(
    'launches headed too',
    async () => {
      const headed: DriverSession = await firefox.launch({ headless: false });
      try {
        await headed.navigate?.(url);
        expect((await headed.screenshot()).width).toBe(1280);
      } finally {
        await headed.close();
      }
    },
    60_000,
  );

  it('fails fast with a clear error when the executable does not exist', async () => {
    const err = await firefox
      .launch({ executablePath: '/nonexistent/firefox' })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'app-not-running' });
    expect((err as Error).message).toContain('/nonexistent/firefox');
  });
});
