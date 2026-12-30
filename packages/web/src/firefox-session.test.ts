import type { SessionInfo } from '@prismtest/core';
import { describe, expect, it } from 'vitest';

import { BidiConnection, BidiError } from './bidi/connection.js';
import type { BidiCookie } from './firefox-cookies.js';
import { FirefoxSession, firefoxNavigationOutcome } from './firefox-session.js';
import { FakeBidiError, FakeBidiTransport, type BidiHandler } from './test-utils/fake-bidi.js';

const INFO: SessionInfo = {
  id: 'abcdefgh.sess-1',
  platform: 'web',
  device: {
    platform: 'web',
    osVersion: 'Linux 6',
    model: 'desktop',
    emulator: false,
    screen: { width: 1280, height: 720, scale: 1, rotation: 0, orientation: 'landscape' },
    browser: { name: 'firefox', version: '162.0' },
  },
};

/** A 1×1 PNG. */
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function setup(handlers: Record<string, BidiHandler> = {}) {
  const transport = new FakeBidiTransport({
    'script.evaluate': () => ({
      type: 'success',
      result: { type: 'string', value: JSON.stringify({ width: 1280, height: 720, scale: 2 }) },
    }),
    'browsingContext.captureScreenshot': () => ({ data: PNG_1X1 }),
    ...handlers,
  });
  const bidi = new BidiConnection(transport);
  let shutdowns = 0;
  const session = new FirefoxSession({
    bidi,
    context: 'CTX',
    info: INFO,
    shutdown: () => {
      shutdowns++;
      return Promise.resolve();
    },
  });
  return { transport, session, shutdowns: () => shutdowns };
}

describe('firefoxNavigationOutcome', () => {
  const nav = (error: string, message: string): BidiError =>
    new BidiError('browsingContext.navigate', error, message);

  it('maps Firefox navigation errors to protocol outcomes', () => {
    expect(firefoxNavigationOutcome(nav('unknown error', 'Error: NS_BINDING_ABORTED'))).toEqual({
      outcome: 'stays',
      errorText: 'NS_BINDING_ABORTED',
    });
    expect(firefoxNavigationOutcome(nav('unknown error', 'Error: deniedPortAccess'))).toEqual({
      outcome: 'invalid-request',
      errorText: 'deniedPortAccess',
    });
    expect(firefoxNavigationOutcome(nav('invalid argument', 'Expected "url"')).outcome).toBe(
      'invalid-request',
    );
    expect(firefoxNavigationOutcome(nav('unsupported operation', 'mailto')).outcome).toBe(
      'invalid-request',
    );
    expect(firefoxNavigationOutcome(nav('unknown error', 'Error: NS_ERROR_UNKNOWN_HOST'))).toEqual({
      outcome: 'navigation-failed',
      errorText: 'NS_ERROR_UNKNOWN_HOST',
    });
    expect(
      firefoxNavigationOutcome(
        nav('unknown error', 'Error: A new navigation interrupted an unfinished navigation'),
      ).outcome,
    ).toBe('navigation-failed');
    expect(
      firefoxNavigationOutcome(
        new BidiError('browsingContext.navigate', 'connection closed', '', true),
      ).outcome,
    ).toBe('crashed');
  });
});

describe('FirefoxSession', () => {
  it('navigates the tab and waits for the load event', async () => {
    const { transport, session } = setup();
    await session.navigate('http://localhost:3000/');
    expect(transport.paramsOf('browsingContext.navigate')).toEqual([
      { context: 'CTX', url: 'http://localhost:3000/', wait: 'complete' },
    ]);
  });

  it('refuses schemes a page does not load before sending anything', async () => {
    const { transport, session } = setup();
    for (const url of ['mailto:ada@example.com', 'javascript:alert(1)', 'foo://bar']) {
      await expect(session.navigate(url)).rejects.toMatchObject({ code: 'invalid-request' });
    }
    expect(transport.methods()).toEqual([]);
  });

  it('reports failed loads with masked URLs, and succeeds when the page stays', async () => {
    let answer = 'Error: NS_ERROR_CONNECTION_REFUSED';
    const { session } = setup({
      'browsingContext.navigate': () => {
        throw new FakeBidiError('unknown error', answer);
      },
    });
    const err = await session
      .navigate('http://ada:s3cret@127.0.0.1:9/login?token=abc123')
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'navigation-failed',
      retryable: false,
      details: {
        url: 'http://***@127.0.0.1:9/login?token=***',
        errorText: 'NS_ERROR_CONNECTION_REFUSED',
      },
    });
    expect((err as Error).message).not.toMatch(/s3cret|abc123/);
    answer = 'Error: deniedPortAccess';
    await expect(session.navigate('http://127.0.0.1:1/')).rejects.toMatchObject({
      code: 'invalid-request',
      details: { errorText: 'deniedPortAccess' },
    });
    answer = 'Error: NS_BINDING_ABORTED';
    await expect(session.navigate('http://127.0.0.1:3000/no-content')).resolves.toBeUndefined();
  });

  it('stops a load that timed out, without waiting for the answer', async () => {
    const { transport, session } = setup();
    transport.held.add('browsingContext.navigate');
    await expect(
      session.navigate('http://127.0.0.1:3000/hang', { timeoutMs: 30 }),
    ).rejects.toMatchObject({ code: 'timeout' });
    expect(transport.paramsOf('script.evaluate')).toEqual([
      { expression: 'window.stop()', target: { context: 'CTX' }, awaitPromise: false },
    ]);
  });

  it('takes screenshots with the requested format, quality and region', async () => {
    const { transport, session } = setup();
    const png = await session.screenshot();
    expect(png).toMatchObject({ format: 'png', width: 1, height: 1, scale: 2, rotation: 0 });
    expect(png.data[0]).toBe(0x89);
    const region = { x: 10, y: 20, width: 30, height: 40 };
    const jpeg = await session.screenshot({ format: 'jpeg', quality: 50, region });
    expect(jpeg).toMatchObject({ format: 'jpeg', region });
    expect(transport.paramsOf('browsingContext.captureScreenshot')).toEqual([
      { context: 'CTX', origin: 'viewport', format: { type: 'image/png' } },
      {
        context: 'CTX',
        origin: 'viewport',
        format: { type: 'image/jpeg', quality: 0.5 },
        clip: { type: 'box', ...region },
      },
    ]);
    // The driver reads the page in its own sandbox.
    expect(transport.paramsOf('script.evaluate')[0]).toMatchObject({
      target: { context: 'CTX', sandbox: 'prism' },
    });
    await expect(
      session.screenshot({ region: { x: 0, y: 0, width: 0, height: 5 } }),
    ).rejects.toMatchObject({ code: 'invalid-request' });
  });

  it('answers unsupported for tree and tap, naming the task that adds them', async () => {
    const { session } = setup();
    await expect(session.tree()).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringContaining('P1-22') as unknown,
    });
    await expect(session.tap({ point: { x: 1, y: 2 } })).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringContaining('P1-23') as unknown,
    });
  });

  it('closes once; later calls reject with session-not-found', async () => {
    const { session, shutdowns } = setup();
    await Promise.all([session.close(), session.close()]);
    expect(shutdowns()).toBe(1);
    await expect(session.screenshot()).rejects.toMatchObject({ code: 'session-not-found' });
  });

  it('cancels a running call on close', async () => {
    const { transport, session } = setup();
    transport.held.add('browsingContext.navigate');
    const pending = session.navigate('http://127.0.0.1:3000/').catch((e: unknown) => e);
    await new Promise((resolve) => setImmediate(resolve));
    await session.close();
    expect(await pending).toMatchObject({ code: 'cancelled' });
  });

  it('reports a dropped connection and a closed tab as app-crashed', async () => {
    const a = setup();
    a.transport.held.add('browsingContext.captureScreenshot');
    const pending = a.session.screenshot().catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 5));
    a.transport.crash();
    expect(await pending).toMatchObject({ code: 'app-crashed' });
    await expect(a.session.screenshot()).rejects.toMatchObject({ code: 'app-crashed' });

    const b = setup();
    b.transport.emit('browsingContext.contextDestroyed', { context: 'OTHER' });
    await expect(b.session.screenshot()).resolves.toMatchObject({ format: 'png' });
    b.transport.emit('browsingContext.contextDestroyed', { context: 'CTX' });
    await expect(b.session.screenshot()).rejects.toMatchObject({
      code: 'app-crashed',
      message: expect.stringContaining('tab was closed') as unknown,
    });
  });
});

/** A cookie store that answers storage.* like Firefox; `refuse` names cookies it rejects. */
function cookieStore(initial: BidiCookie[] = [], refuse: (name: string) => boolean = () => false) {
  let cookies = [...initial];
  const key = (c: { name: string; domain: string; path?: string }): string =>
    `${c.name}|${c.domain}|${c.path ?? '/'}`;
  const handlers: Record<string, BidiHandler> = {
    'storage.getCookies': () => ({ cookies, partitionKey: {} }),
    'storage.setCookie': (params) => {
      const cookie = params['cookie'] as BidiCookie;
      if (refuse(cookie.name)) {
        throw new FakeBidiError('unable to set cookie', `Cookie “${cookie.name}” was rejected`);
      }
      cookies = [
        ...cookies.filter((c) => key(c) !== key(cookie)),
        { sameSite: 'default', ...cookie, path: cookie.path ?? '/' },
      ];
      return { partitionKey: {} };
    },
    'storage.deleteCookies': (params) => {
      const filter = params['filter'] as Partial<BidiCookie> | undefined;
      cookies =
        filter === undefined
          ? []
          : cookies.filter(
              (c) =>
                !(
                  (filter.name === undefined || c.name === filter.name) &&
                  (filter.domain === undefined || c.domain === filter.domain) &&
                  (filter.path === undefined || c.path === filter.path)
                ),
            );
      return { partitionKey: {} };
    },
  };
  return { handlers, cookies: () => cookies };
}

const kept: BidiCookie = {
  name: 'sid',
  value: { type: 'string', value: 'old' },
  domain: 'localhost',
  path: '/',
  httpOnly: true,
  secure: false,
  sameSite: 'lax',
};

describe('FirefoxSession cookies', () => {
  it('gets cookies, filtered by core rules', async () => {
    const store = cookieStore([
      kept,
      { ...kept, name: 'other', domain: '.example.com', value: { type: 'string', value: 'x' } },
    ]);
    const { session } = setup(store.handlers);
    expect((await session.getCookies()).map((c) => c.name)).toEqual(['sid', 'other']);
    expect(await session.getCookies({ urls: ['https://shop.example.com/'] })).toEqual([
      expect.objectContaining({ name: 'other', domain: 'example.com', hostOnly: false }),
    ]);
  });

  it('sets a batch, and removes a cookie whose expiry has passed', async () => {
    const store = cookieStore([kept]);
    const { transport, session } = setup(store.handlers);
    await session.setCookies([
      { name: 'a', value: '1', domain: 'localhost' },
      { name: 'sid', value: '', domain: 'localhost', expires: 1 },
    ]);
    expect(store.cookies().map((c) => c.name)).toEqual(['a']);
    expect(transport.paramsOf('storage.deleteCookies')).toEqual([
      { filter: { name: 'sid', domain: 'localhost', path: '/' } },
    ]);
  });

  it('undoes the batch when the browser refuses a cookie, naming it but not values', async () => {
    const store = cookieStore([kept], (name) => name === 'bad;name');
    const { session } = setup(store.handlers);
    const err = await session
      .setCookies([
        { name: 'sid', value: 'replaced-secret', domain: 'localhost' },
        { name: 'new', value: 'n', domain: 'localhost' },
        { name: 'bad;name', value: 'x', domain: 'localhost' },
      ])
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'invalid-request',
      retryable: false,
      details: { cookie: 'bad;name' },
    });
    expect((err as Error).message).not.toContain('replaced-secret');
    expect(store.cookies()).toEqual([kept]);
  });

  it('undoes the batch when a cookie is missing on read-back', async () => {
    const store = cookieStore([kept]);
    const set = store.handlers['storage.setCookie'];
    const { session } = setup({
      ...store.handlers,
      // Accepted, but not stored (like a store that drops it silently).
      'storage.setCookie': (params) =>
        (params['cookie'] as BidiCookie).name === 'dropped' ? { partitionKey: {} } : set?.(params),
    });
    const err = await session
      .setCookies([
        { name: 'sid', value: 'new', domain: 'localhost' },
        { name: 'dropped', value: 'd', domain: 'localhost' },
      ])
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid-request', details: { cookies: ['dropped'] } });
    expect(store.cookies()).toEqual([kept]);
  });

  it('refuses an invalid batch before sending anything', async () => {
    const store = cookieStore();
    const { transport, session } = setup(store.handlers);
    await expect(
      session.setCookies([{ name: 'x', value: 'v', domain: 'localhost:3000' }]),
    ).rejects.toMatchObject({ code: 'invalid-request' });
    await expect(session.setCookies('sid=1' as unknown as [])).rejects.toMatchObject({
      code: 'invalid-request',
      details: { param: 'cookies' },
    });
    expect(transport.methods()).toEqual([]);
  });

  it('clears every cookie, or the selected ones by name, domain and path', async () => {
    const store = cookieStore([kept, { ...kept, name: 'far', domain: '.example.com' }]);
    const { transport, session } = setup(store.handlers);
    await session.clearCookies({ domain: 'example.com' });
    expect(store.cookies().map((c) => c.name)).toEqual(['sid']);
    expect(transport.paramsOf('storage.deleteCookies')).toEqual([
      { filter: { name: 'far', domain: '.example.com', path: '/' } },
    ]);
    await session.clearCookies();
    expect(store.cookies()).toEqual([]);
    expect(transport.paramsOf('storage.deleteCookies').at(-1)).toEqual({});
  });

  it('fails a filtered clear that the browser ignores twice, naming the cookie', async () => {
    const store = cookieStore([kept]);
    const { session } = setup({ ...store.handlers, 'storage.deleteCookies': () => ({}) });
    await expect(session.clearCookies({ name: 'sid' })).rejects.toMatchObject({
      code: 'internal',
      details: { cookies: ['sid'] },
    });
  });
});
