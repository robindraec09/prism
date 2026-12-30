import { readFileSync } from 'node:fs';

import type { SessionInfo } from '@prismtest/core';
import { describe, expect, it } from 'vitest';

import { BidiConnection } from './bidi/connection.js';
import {
  CANCELLED_NAVIGATION_URL,
  FirefoxSession,
  firefoxNavigationOutcome,
  fromBidiCookie,
  navigationErrorText,
  toBidiCookie,
  type BidiCookie,
} from './firefox-session.js';
import { FakeBidiError, FakeBidiTransport, type BidiHandler } from './test-utils/fake-bidi.js';

/** Messages recorded from Firefox 162 (see the file's `about`). */
const recorded = JSON.parse(
  readFileSync(new URL('./fixtures/firefox-162.bidi.json', import.meta.url), 'utf8'),
) as Record<string, { error?: string; message?: string; result?: Record<string, unknown> }>;

const CONTEXT = '4a0e6a59-07fb-4c95-b9be-0fa7ffcfdbc3';

/** A recorded error answer as the fake browser's handler. */
function fails(name: string): BidiHandler {
  return () => {
    const message = recorded[name];
    throw new FakeBidiError(message?.error ?? 'unknown error', message?.message ?? '');
  };
}

const INFO: SessionInfo = {
  id: 'abcdefgh.sess-1',
  platform: 'web',
  device: {
    platform: 'web',
    osVersion: 'Linux',
    model: 'desktop',
    emulator: false,
    screen: { width: 1280, height: 720, scale: 1, rotation: 0, orientation: 'landscape' },
    browser: { name: 'firefox', version: '162.0.2' },
  },
};

function session(handlers: Record<string, BidiHandler> = {}): {
  transport: FakeBidiTransport;
  session: FirefoxSession;
  shutdowns: () => number;
} {
  const transport = new FakeBidiTransport({
    'session.subscribe': () => recorded['subscribe']?.result,
    ...handlers,
  });
  let shutdowns = 0;
  const s = new FirefoxSession({
    bidi: new BidiConnection(transport),
    context: CONTEXT,
    info: INFO,
    shutdown: () => {
      shutdowns++;
      return Promise.resolve();
    },
  });
  return { transport, session: s, shutdowns: () => shutdowns };
}

describe('Firefox navigation outcomes (protocol.md §6.3)', () => {
  it('maps recorded Firefox errors', () => {
    const outcome = (name: string, status?: number): string => {
      const m = recorded[name];
      return firefoxNavigationOutcome(m?.error ?? '', m?.message ?? '', status);
    };
    expect(outcome('navigateMalformed')).toBe('invalid-request');
    expect(outcome('navigateDeniedPort')).toBe('invalid-request');
    expect(outcome('navigateUnknownHost')).toBe('navigation-failed');
    expect(outcome('navigateRefused')).toBe('navigation-failed');
    // NS_BINDING_ABORTED is a 204/205 only when the document's response said so.
    expect(outcome('navigateNoContent', 204)).toBe('stays');
    expect(outcome('navigateNoContent', 205)).toBe('stays');
    expect(outcome('navigateNoContent', 200)).toBe('navigation-failed');
    expect(outcome('navigateNoContent')).toBe('navigation-failed');
    expect(navigationErrorText('Error: NS_ERROR_UNKNOWN_HOST')).toBe('NS_ERROR_UNKNOWN_HOST');
    expect(navigationErrorText('plain')).toBe('plain');
  });
});

describe('FirefoxSession.navigate', () => {
  it('navigates with wait: complete, listening to responses of its own tab only meanwhile', async () => {
    const { transport, session: s } = session();
    await s.navigate('http://localhost:3000/');
    expect(transport.methods()).toEqual([
      'session.subscribe',
      'browsingContext.navigate',
      'session.unsubscribe',
    ]);
    expect(transport.sent[0]?.params).toEqual({
      events: ['network.responseStarted'],
      contexts: [CONTEXT],
    });
    expect(transport.sent[1]?.params).toEqual({
      context: CONTEXT,
      url: 'http://localhost:3000/',
      wait: 'complete',
    });
    expect(transport.sent[2]?.params).toEqual({
      subscriptions: ['674ae8c3-682b-45d6-ad13-992f5c2d93a3'],
    });
  });

  it('skips the network events for URLs that cannot answer 204', async () => {
    const { transport, session: s } = session();
    await s.navigate('data:text/html,<p>hi</p>');
    await s.navigate('about:blank');
    expect(transport.methods()).toEqual(['browsingContext.navigate', 'browsingContext.navigate']);
  });

  it('succeeds on a 204 response (recorded), and fails a real abort', async () => {
    let status = 204;
    const { transport, session: s } = session({
      'browsingContext.navigate': () => {
        const event = recorded['responseStartedNoContent'] as unknown as {
          params: Record<string, unknown>;
        };
        transport.emit('network.responseStarted', {
          ...event.params,
          response: { status },
        });
        return fails('navigateNoContent')({});
      },
    });
    await s.navigate('http://127.0.0.1:38557/204');
    status = 200;
    await expect(s.navigate('http://127.0.0.1:38557/abort')).rejects.toMatchObject({
      code: 'navigation-failed',
      details: { errorText: 'NS_BINDING_ABORTED' },
    });
  });

  it('ignores responses of other tabs and of subresources', async () => {
    const { transport, session: s } = session({
      'browsingContext.navigate': () => {
        transport.emit('network.responseStarted', {
          context: 'other',
          navigation: 'n1',
          response: { status: 204 },
        });
        transport.emit('network.responseStarted', {
          context: CONTEXT,
          navigation: null,
          response: { status: 204 },
        });
        return fails('navigateNoContent')({});
      },
    });
    await expect(s.navigate('http://localhost/')).rejects.toMatchObject({
      code: 'navigation-failed',
    });
  });

  it('maps refused connections, bad URLs and blocked ports, masking the URL', async () => {
    const run = async (name: string, url: string): Promise<unknown> =>
      session({ 'browsingContext.navigate': fails(name) })
        .session.navigate(url)
        .catch((e: unknown) => e);
    expect(await run('navigateRefused', 'http://localhost:1/?token=s3cr3t')).toMatchObject({
      code: 'navigation-failed',
      details: { url: 'http://localhost:1/?token=***', errorText: 'NS_ERROR_CONNECTION_REFUSED' },
    });
    const malformed = await run('navigateMalformed', 'http://exa mple.com/');
    expect(malformed).toMatchObject({ code: 'invalid-request' });
    expect((malformed as Error).message).toContain('it is not a valid URL');
    expect(await run('navigateDeniedPort', 'http://localhost:6000/')).toMatchObject({
      code: 'invalid-request',
      details: { errorText: 'deniedPortAccess' },
    });
  });

  it('refuses schemes a page does not load before sending anything', async () => {
    const { transport, session: s } = session();
    await expect(s.navigate('javascript:alert(1)')).rejects.toMatchObject({
      code: 'invalid-request',
      details: { scheme: 'javascript' },
    });
    expect(transport.sent).toEqual([]);
  });

  it('still navigates when the browser cannot subscribe to network events', async () => {
    const { transport, session: s } = session({
      'session.subscribe': () => {
        throw new FakeBidiError('invalid argument', 'no such event');
      },
    });
    await s.navigate('http://localhost/');
    expect(transport.methods()).toEqual(['session.subscribe', 'browsingContext.navigate']);
  });

  it('times out, cancels the load and unsubscribes without waiting, and the next call runs', async () => {
    const { transport, session: s } = session();
    transport.held.add('browsingContext.navigate');
    await expect(s.navigate('http://localhost/hang', { timeoutMs: 50 })).rejects.toMatchObject({
      code: 'timeout',
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(transport.methods()).toEqual([
      'session.subscribe',
      'browsingContext.navigate',
      'browsingContext.navigate',
      'session.unsubscribe',
    ]);
    // A navigation to an empty page cancels the load, so a late response cannot replace the
    // next page.
    expect(transport.sent[2]?.params).toEqual({
      context: CONTEXT,
      url: CANCELLED_NAVIGATION_URL,
      wait: 'none',
    });
    transport.held.clear();
    await s.navigate('data:text/html,<p>next</p>');
    expect(transport.sent.slice(4).map((c) => c.params['url'])).toEqual([
      'data:text/html,<p>next</p>',
    ]);
  });

  it('cancels the load of a cancelled navigate before the next navigate starts', async () => {
    let blanked = false;
    const answered: string[] = [];
    const { transport, session: s } = session({
      'browsingContext.navigate': async (params) => {
        if (params['url'] === CANCELLED_NAVIGATION_URL) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          blanked = true;
        } else {
          // The empty page of the cancelled call has been answered before this one is sent.
          answered.push(`${String(params['url'])} after blank: ${String(blanked)}`);
        }
        return { navigation: 'n', url: params['url'] };
      },
    });
    transport.held.add('browsingContext.navigate');
    const controller = new AbortController();
    const pending = s.navigate('data:text/html,<p>slow</p>', { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 5));
    transport.held.clear();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    await s.navigate('data:text/html,<p>next</p>');
    expect(transport.sent.map((c) => c.params['url'])).toEqual([
      'data:text/html,<p>slow</p>',
      CANCELLED_NAVIGATION_URL,
      'data:text/html,<p>next</p>',
    ]);
    expect(answered).toEqual(['data:text/html,<p>next</p> after blank: true']);
  });

  it('does not cancel anything after a navigation the browser answered', async () => {
    const { transport, session: s } = session({
      'browsingContext.navigate': fails('navigateRefused'),
    });
    await expect(s.navigate('http://localhost:1/')).rejects.toMatchObject({
      code: 'navigation-failed',
    });
    await s.navigate('data:text/html,<p>ok</p>').catch(() => undefined);
    expect(transport.sent.map((c) => c.params['url'])).not.toContain(CANCELLED_NAVIGATION_URL);
  });

  it('turns a closed connection into app-crashed and fails later calls the same way', async () => {
    const { transport, session: s } = session();
    transport.held.add('browsingContext.navigate');
    const pending = s.navigate('http://localhost/');
    await new Promise((resolve) => setTimeout(resolve, 5));
    transport.crash(new Error('WebSocket closed with code 1006'));
    await expect(pending).rejects.toMatchObject({ code: 'app-crashed' });
    await expect(s.screenshot()).rejects.toMatchObject({ code: 'app-crashed' });
  });
});

describe('FirefoxSession.screenshot', () => {
  const PNG_1x1 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  it('captures the viewport as PNG with the page scale', async () => {
    const { transport, session: s } = session({
      'script.evaluate': () => recorded['evaluateDpr']?.result,
      'browsingContext.captureScreenshot': () => ({ data: PNG_1x1 }),
    });
    const shot = await s.screenshot();
    expect(shot).toMatchObject({ format: 'png', width: 1, height: 1, scale: 2, rotation: 0 });
    expect(transport.sent[1]?.params).toEqual({
      context: CONTEXT,
      origin: 'viewport',
      format: { type: 'image/png' },
    });
  });

  it('passes JPEG quality as 0–1 and a region as a viewport box', async () => {
    const { transport, session: s } = session({
      'browsingContext.captureScreenshot': () => ({ data: PNG_1x1 }),
    });
    const region = { x: 10, y: 20, width: 100, height: 50 };
    const shot = await s.screenshot({ format: 'jpeg', quality: 80, region });
    expect(shot.region).toEqual(region);
    expect(shot.scale).toBe(1);
    expect(transport.sent[1]?.params).toEqual({
      context: CONTEXT,
      origin: 'viewport',
      format: { type: 'image/jpeg', quality: 0.8 },
      clip: { type: 'box', ...region },
    });
    await expect(
      s.screenshot({ region: { x: 0, y: 0, width: -1, height: 5 } }),
    ).rejects.toMatchObject({ code: 'invalid-request' });
  });
});

describe('Firefox cookies', () => {
  it('converts recorded BiDi cookies: dot means a domain cookie, expiry in seconds', () => {
    const [domain, host] = (recorded['getCookies']?.result?.['cookies'] ?? []) as BidiCookie[];
    expect({ ...fromBidiCookie(domain as BidiCookie) }).toEqual({
      name: 'd',
      value: 'v2',
      domain: 'example.com',
      hostOnly: false,
      path: '/',
      expires: 1798623533000,
      secure: true,
      httpOnly: true,
      sameSite: 'Strict',
    });
    // sameSite 'default' (not set) is left out, like a cookie without the attribute.
    expect({ ...fromBidiCookie(host as BidiCookie) }).toEqual({
      name: 'srv',
      value: '1',
      domain: '127.0.0.1',
      hostOnly: true,
      path: '/',
      secure: false,
      httpOnly: false,
    });
    expect(
      fromBidiCookie({
        ...(host as BidiCookie),
        value: { type: 'base64', value: Buffer.from('bytes').toString('base64') },
      }).value,
    ).toBe('bytes');
  });

  it('builds setCookie parameters after core checks them', () => {
    expect(toBidiCookie({ name: 'sid', value: 'v', domain: 'Localhost' }, 0)).toEqual({
      name: 'sid',
      value: { type: 'string', value: 'v' },
      domain: 'localhost',
      path: '/',
      httpOnly: false,
      secure: false,
    });
    expect(
      toBidiCookie(
        {
          name: 'sid',
          value: 'v',
          domain: 'example.com',
          hostOnly: false,
          path: '/app',
          secure: true,
          httpOnly: true,
          sameSite: 'None',
          expires: 10_500,
        },
        0,
        1_000,
      ),
    ).toEqual({
      name: 'sid',
      value: { type: 'string', value: 'v' },
      domain: '.example.com',
      path: '/app',
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      expiry: 11,
    });
    expect(
      toBidiCookie({ name: 'old', value: 'v', domain: 'localhost', expires: 500 }, 0, 1_000).expiry,
    ).toBe(1);
    expect(() =>
      toBidiCookie({ name: 'x', value: 'v', domain: 'localhost', sameSite: 'None' }, 3),
    ).toThrow(/secure/);
  });

  /** A fake cookie store behind storage.* commands. */
  function store(initial: BidiCookie[] = [], refuse?: string): Record<string, BidiHandler> {
    let cookies = [...initial];
    const same = (a: { name: string; domain: string; path: string }, b: typeof a): boolean =>
      a.name === b.name && a.domain === b.domain && a.path === b.path;
    return {
      'storage.getCookies': () => ({ cookies, partitionKey: {} }),
      'storage.setCookie': (params) => {
        const c = params['cookie'] as BidiCookie;
        if (c.name === refuse) return fails('setCookieRefused')({});
        cookies = cookies.filter((o) => !same(o, c));
        if (c.expiry !== 1) cookies.push({ ...c, sameSite: c.sameSite ?? 'default' });
        return { partitionKey: {} };
      },
      'storage.deleteCookies': (params) => {
        const f = params['filter'] as { name: string; domain: string; path: string } | undefined;
        cookies = f === undefined ? [] : cookies.filter((o) => !same(o, f));
        return { partitionKey: {} };
      },
    };
  }

  it('reads, filters, sets and clears cookies', async () => {
    const recordedCookies = (recorded['getCookies']?.result?.['cookies'] ?? []) as BidiCookie[];
    const { session: s } = session(store(recordedCookies));
    expect((await s.getCookies()).map((c) => c.name)).toEqual(['d', 'srv']);
    expect((await s.getCookies({ domain: 'example.com' })).map((c) => c.name)).toEqual(['d']);
    await s.setCookies([{ name: 'sid', value: 'secret-session-value', domain: 'localhost' }]);
    expect((await s.getCookies({ name: 'sid' }))[0]).toMatchObject({ hostOnly: true });
    await s.clearCookies({ name: 'd' });
    expect((await s.getCookies()).map((c) => c.name)).toEqual(['srv', 'sid']);
    await s.clearCookies();
    expect(await s.getCookies()).toEqual([]);
  });

  it('undoes a batch when the browser refuses one cookie, restoring what it replaced', async () => {
    const { transport, session: s } = session(
      store(
        [
          {
            name: 'keep',
            value: { type: 'string', value: 'old' },
            domain: 'localhost',
            path: '/',
            httpOnly: false,
            secure: false,
            sameSite: 'default',
          },
        ],
        'b;x',
      ),
    );
    const err = await s
      .setCookies([
        { name: 'keep', value: 'new', domain: 'localhost' },
        { name: 'added', value: 'x', domain: 'localhost' },
        { name: 'b;x', value: 'v', domain: 'localhost' },
      ])
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid-request' });
    expect((err as Error).message).toContain('"b;x"');
    const left = await s.getCookies();
    expect(left.map((c) => [c.name, c.value])).toEqual([['keep', 'old']]);
    expect(transport.methods()).toContain('storage.deleteCookies');
  });

  it('undoes a batch when a cookie is missing from the store afterwards', async () => {
    const handlers = store();
    const { session: s } = session({
      ...handlers,
      // Firefox accepts the command but stores nothing (a public suffix, for example).
      'storage.setCookie': (params) =>
        (params['cookie'] as { name: string }).name === 'dropped'
          ? { partitionKey: {} }
          : handlers['storage.setCookie']?.(params),
    });
    const err = await s
      .setCookies([
        { name: 'ok', value: 'v', domain: 'localhost' },
        { name: 'dropped', value: 'v', domain: 'co.uk', hostOnly: false },
      ])
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid-request', details: { cookies: ['dropped'] } });
    expect(await s.getCookies()).toEqual([]);
  });

  it('refuses a non-array before sending anything', async () => {
    const { transport, session: s } = session();
    await expect(s.setCookies('sid=1' as never)).rejects.toMatchObject({
      code: 'invalid-request',
    });
    expect(transport.sent).toEqual([]);
  });
});

describe('FirefoxSession scope and close', () => {
  it('answers unsupported for tree and tap, naming the feature', async () => {
    const { transport, session: s } = session();
    await expect(s.tree()).rejects.toMatchObject({
      code: 'unsupported',
      details: { feature: 'tree.get', browser: 'firefox' },
    });
    await expect(s.tap({ point: { x: 1, y: 1 } } as never)).rejects.toMatchObject({
      code: 'unsupported',
      details: { feature: 'action.tap' },
    });
    expect(transport.sent).toEqual([]);
    expect(s.capabilities.size).toBe(0);
  });

  it('shuts the browser down once, and later calls fail with session-not-found', async () => {
    const { session: s, shutdowns } = session();
    await Promise.all([s.close(), s.close()]);
    await s.close();
    expect(shutdowns()).toBe(1);
    await expect(s.navigate('about:blank')).rejects.toMatchObject({ code: 'session-not-found' });
  });
});
