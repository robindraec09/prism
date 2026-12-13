import { maskSecrets, setLaunchDefaults, type TestInfo } from '@prismtest/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  apiConfigFromUse,
  apiFixture,
  checkApiConfig,
  createApiClient,
  type ApiClient,
} from './fixture.js';
import { startHandlerServer, type HandlerServer } from './test-utils/server.js';

let server: HandlerServer | undefined;

afterEach(async () => {
  setLaunchDefaults({});
  await server?.close();
  server = undefined;
});

async function echo(): Promise<HandlerServer> {
  server = await startHandlerServer((req, res) => {
    if (req.url === '/hang') return;
    res.writeHead(200, {
      'content-type': 'application/json',
      ...(req.url?.endsWith('/login') === true
        ? { 'set-cookie': 'sid=fixture-sid; HttpOnly' }
        : {}),
    });
    res.end(JSON.stringify({ url: req.url, headers: req.headers }));
  });
  return server;
}

describe('checkApiConfig', () => {
  it('accepts valid options and names the option, the value and an example otherwise', () => {
    expect(
      checkApiConfig({
        baseUrl: 'http://localhost:3000/api',
        headers: { a: 'b' },
        timeoutMs: 0,
        cookies: false,
        maskHeaders: ['x'],
      }),
    ).toBeDefined();
    const bad: [unknown, string][] = [
      ['x', 'use.api must be an object, but got "x".'],
      [
        { baseUrl: 'localhost:3000' },
        `use.api.baseUrl must be an absolute http: or https: URL, but got "localhost:3000". For example: baseUrl: 'http://localhost:3000/api'.`,
      ],
      [{ baseUrl: 'ftp://ada:pw@host/' }, 'but got "ftp://***:***@host/"'],
      [{ headers: { a: 1 } }, 'use.api.headers must be an object of strings'],
      [{ timeoutMs: -1 }, 'use.api.timeoutMs must be a finite number of milliseconds >= 0'],
      [{ cookies: 'yes' }, 'use.api.cookies must be true or false, but got "yes".'],
      [{ maskHeaders: [''] }, 'use.api.maskHeaders must be an array of header names'],
      [
        { baseURL: 'http://x' },
        'use.api.baseURL is not an option of the api fixture. Known options: baseUrl, headers, timeoutMs, cookies, maskHeaders.',
      ],
    ];
    for (const [value, message] of bad) {
      expect(() => checkApiConfig(value)).toThrow(message);
    }
  });

  it('falls back to use.baseUrl only when it is an http(s) URL', () => {
    expect(apiConfigFromUse({ baseUrl: 'http://shop.test' })).toEqual({
      baseUrl: 'http://shop.test',
    });
    expect(apiConfigFromUse({ baseUrl: 'file:///tmp/x.html' })).toEqual({});
    expect(
      apiConfigFromUse({
        baseUrl: 'http://shop.test',
        api: { baseUrl: 'http://api.test', timeoutMs: 5 },
      }),
    ).toEqual({ baseUrl: 'http://api.test', timeoutMs: 5 });
  });
});

describe('createApiClient', () => {
  it('applies base URL and headers, registers secret header values, and keeps cookies for api.session', async () => {
    const { url } = await echo();
    const api = createApiClient({
      baseUrl: `${url}/v1`,
      headers: {
        authorization: 'Bearer cfg-token-123',
        'x-tenant': 'acme',
        'x-acme-key': 'acme-key-9',
      },
      maskHeaders: ['x-acme-key'],
    });
    try {
      const res = await api.get('/orders');
      const seen = res.json<{ url: string; headers: Record<string, string> }>();
      expect(seen.url).toBe('/v1/orders');
      expect(seen.headers['x-tenant']).toBe('acme');
      expect(res.request.headers['x-acme-key']).toBe('***');
      expect(maskSecrets('Bearer cfg-token-123 / cfg-token-123 / acme-key-9 / acme')).toBe(
        '*** / *** / *** / acme',
      );
      await api.get('/login');
      expect(api.session.cookies.map((c) => [c.name, c.value])).toEqual([['sid', 'fixture-sid']]);
      expect(Object.isFrozen(api)).toBe(true);
    } finally {
      await api.close();
    }
  });

  it('has no session with cookies off', () => {
    const api = createApiClient({ cookies: false });
    expect(() => api.session).toThrow('needs a client with cookies on');
  });

  it('aborts requests when its signal aborts', async () => {
    const { url } = await echo();
    const controller = new AbortController();
    const api = createApiClient({ baseUrl: url, signal: controller.signal });
    const pending = api.get('/hang');
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
    await api.close();
  });
});

describe('apiFixture', () => {
  it('creates a client from use.api (base URL from use.baseUrl) with the test signal', async () => {
    const { url } = await echo();
    setLaunchDefaults({ baseUrl: url, api: { timeoutMs: 5_000 } });
    const controller = new AbortController();
    let api: ApiClient | undefined;
    await apiFixture(
      {},
      async (value) => {
        api = value;
        expect((await value.get('/x').json<{ url: string }>()).url).toBe('/x');
        const pending = value.get('/hang');
        controller.abort(); // the test timed out
        await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
      },
      { signal: controller.signal } as TestInfo,
    );
    expect(api?.cookies).toBeDefined();
  });

  it('closes the client after a passing test (its keep-alive sockets are closed)', async () => {
    const s = await echo();
    setLaunchDefaults({ baseUrl: s.url });
    await apiFixture(
      {},
      async (api) => {
        await api.get('/x');
        expect(s.openSockets()).toBe(1); // kept alive while the test runs
      },
      { signal: new AbortController().signal } as TestInfo,
    );
    await vi.waitFor(() => expect(s.openSockets()).toBe(0));
  });

  it('passes a failure of the test through after closing the client', async () => {
    const boom = new Error('test failed');
    await expect(
      apiFixture({}, () => Promise.reject(boom), {
        signal: new AbortController().signal,
      } as TestInfo),
    ).rejects.toBe(boom);
  });

  it('fails with a clear message for an invalid use.api', async () => {
    setLaunchDefaults({ api: { baseUrl: 'nope' } });
    await expect(
      apiFixture({}, () => Promise.resolve(), { signal: new AbortController().signal } as TestInfo),
    ).rejects.toThrow('use.api.baseUrl must be an absolute http: or https: URL');
  });
});
