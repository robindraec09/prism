import { getEventListeners } from 'node:events';
import { createServer as createNetServer, type Socket } from 'node:net';
import { inspect } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createHttpClient,
  HttpRequestError,
  HttpTimeoutError,
  type HttpClient,
  type Middleware,
  type RequestMetrics,
} from './index.js';
import { startTestServer, type Echo, type TestServer } from './test-utils/server.js';

let server: TestServer;
let api: HttpClient;

beforeAll(async () => {
  server = await startTestServer();
  api = createHttpClient({ baseURL: server.url });
});

afterAll(async () => {
  await api.close();
  await server.close();
});

async function rejection(promise: Promise<unknown>): Promise<HttpRequestError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(HttpRequestError);
    return err as HttpRequestError;
  }
  throw new Error('expected the request to fail');
}

describe('methods, URLs and query', () => {
  const methods = ['get', 'post', 'put', 'patch', 'delete', 'options'] as const;
  it.each(methods)('sends %s with the right method', async (method: (typeof methods)[number]) => {
    const echo = await api[method]('/echo').json<Echo>();
    expect(echo.method).toBe(method.toUpperCase());
  });

  it('sends HEAD and returns an empty body', async () => {
    const res = await api.head('/echo');
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(0);
  });

  it('sends the path, query, host and URL credentials the URL holds', async () => {
    const port = new URL(server.url).port;
    const echo = await api
      .get(`http://us%40er:p%3Ass@127.0.0.1:${port}/echo?x=1&y=%2F&z=a%20b#frag`)
      .json<Echo>();
    expect(echo.url).toBe('/echo?x=1&y=%2F&z=a%20b');
    expect(echo.headers.host).toBe(`127.0.0.1:${port}`);
    expect(echo.headers.authorization).toBe(
      `Basic ${Buffer.from('us@er:p:ss').toString('base64')}`,
    );
  });

  it('sends any method token through request()', async () => {
    const echo = await api.request('/echo', { method: 'propfind' }).json<Echo>();
    expect(echo.method).toBe('PROPFIND');
  });

  it('appends request paths to the base URL path', async () => {
    const scoped = api.extend({ baseURL: `${server.url}/api/v1/` });
    const echo = await scoped.get('/orders').json<Echo>();
    expect(echo.url).toBe('/api/v1/orders');
  });

  it('uses absolute URLs as they are', async () => {
    const other = createHttpClient({ baseURL: 'http://example.invalid' });
    const echo = await other.get(`${server.url}/echo`).json<Echo>();
    expect(echo.url).toBe('/echo');
    await other.close();
  });

  it('rejects a relative URL without a base URL, with a hint', async () => {
    const bare = createHttpClient();
    await expect(bare.get('/echo')).rejects.toThrow(/without a base URL.*baseURL/);
    await bare.close();
  });

  it('rejects non-HTTP protocols', async () => {
    await expect(api.get('ftp://127.0.0.1/file')).rejects.toThrow(
      /Unsupported URL protocol "ftp:"/,
    );
  });

  it('appends query parameters, repeating arrays and skipping null and undefined', async () => {
    const echo = await api
      .get('/echo?fixed=1', {
        query: { q: 'a b', page: 2, on: true, tag: ['x', 'y'], none: null, missing: undefined },
      })
      .json<Echo>();
    expect(echo.url).toBe('/echo?fixed=1&q=a+b&page=2&on=true&tag=x&tag=y');
  });

  it('accepts URLSearchParams as query', async () => {
    const echo = await api.get('/echo', { query: new URLSearchParams([['k', 'v']]) }).json<Echo>();
    expect(echo.url).toBe('/echo?k=v');
  });
});

describe('headers', () => {
  it('merges default and request headers case-insensitively; undefined removes one', async () => {
    const client = api.extend({ headers: { 'X-Default': 'd', 'X-Remove': 'r', Accept: 'a' } });
    const echo = await client
      .get('/echo', { headers: { 'x-default': 'override', 'X-Remove': undefined, 'X-Num': 3 } })
      .json<Echo>();
    expect(echo.headers['x-default']).toBe('override');
    expect(echo.headers['x-remove']).toBeUndefined();
    expect(echo.headers['x-num']).toBe('3');
    expect(echo.headers.accept).toBe('a');
  });

  it('fails with INVALID_REQUEST for a header value Node refuses', async () => {
    const err = await rejection(api.get('/echo', { headers: { 'x-bad': 'a\nb' } }));
    expect(err.code).toBe('INVALID_REQUEST');
  });
});

describe('bodies', () => {
  it('serialises json with a JSON content type and length', async () => {
    const echo = await api.post('/echo', { json: { sku: 'TSHIRT-M', qty: 2 } }).json<Echo>();
    expect(JSON.parse(echo.body)).toEqual({ sku: 'TSHIRT-M', qty: 2 });
    expect(echo.headers['content-type']).toBe('application/json');
    expect(echo.headers['content-length']).toBe(String(Buffer.byteLength(echo.body)));
  });

  it('keeps an explicit content type', async () => {
    const echo = await api
      .post('/echo', { json: [1], headers: { 'Content-Type': 'application/vnd.api+json' } })
      .json<Echo>();
    expect(echo.headers['content-type']).toBe('application/vnd.api+json');
  });

  it('sends text bodies as UTF-8', async () => {
    const echo = await api.put('/echo', { body: 'héllo' }).json<Echo>();
    expect(echo.body).toBe('héllo');
    expect(echo.headers['content-type']).toBe('text/plain;charset=utf-8');
    expect(echo.headers['content-length']).toBe('6');
  });

  it('sends byte bodies', async () => {
    const bytes = new Uint8Array([0, 104, 105, 0]).subarray(1, 3);
    const echo = await api.post('/echo', { body: bytes }).json<Echo>();
    expect(echo.body).toBe('hi');
    expect(echo.headers['content-type']).toBe('application/octet-stream');
  });

  it('refuses more than one body option', async () => {
    await expect(api.post('/echo', { json: {}, body: 'x' })).rejects.toThrow(
      /only one body, but it has `json` and `body`/,
    );
    await expect(api.post('/echo', { form: { a: 1 }, multipart: { b: 2 } })).rejects.toThrow(
      /only one body, but it has `form` and `multipart`/,
    );
  });
});

describe('responses', () => {
  it('returns error statuses as responses, not errors', async () => {
    const res = await api.get('/status/503');
    expect(res.status).toBe(503);
    expect(res.ok).toBe(false);
    expect(res.statusText).toBe('Service Unavailable');
    expect(res.text()).toBe('status 503');
  });

  it('exposes headers, case-insensitive lookup and set-cookie as a list', async () => {
    const res = await api.get('/cookies');
    expect(res.header('X-Multi')).toBe('a, b');
    expect(res.headers['x-multi']).toBe('a, b');
    expect(res.getSetCookie()).toEqual(['sid=secret-session; HttpOnly', 'theme=dark']);
  });

  it('decodes text with the charset from content-type', async () => {
    expect((await api.get('/latin1')).text()).toBe('café');
  });

  it('reads large bodies whole', async () => {
    const res = await api.get('/large', { query: { bytes: 3_000_000 } });
    expect(res.body.length).toBe(3_000_000);
  });

  it('explains a body that is not JSON', async () => {
    const res = await api.get('/not-json');
    expect(() => res.json()).toThrow(SyntaxError);
    expect(() => res.json()).not.toThrow(/oops/);
    expect(() => res.json()).toThrow(
      /GET http:\/\/127\.0\.0\.1:\d+\/not-json \(status 200, content-type text\/html, 17 bytes\) is not valid JSON\. Call res\.text\(\)/,
    );
  });

  it('names the parse position when V8 reports one, without the body', async () => {
    const res = await api.get('/bad-json');
    expect(() => res.json()).toThrow(
      /9 bytes\) is not valid JSON \(parse error at character 8\)\./,
    );
    expect(() => res.json()).not.toThrow(/"a"/);
  });

  it('offers json() and text() on the response promise', async () => {
    expect(await api.get('/status/200').text()).toBe('status 200');
    expect(await api.get('/echo').json<Echo>()).toMatchObject({ method: 'GET' });
  });

  it('reports phase timings', async () => {
    const res = await api.get('/echo');
    const t = res.timings;
    for (const value of Object.values(t)) {
      expect(value).toBeGreaterThanOrEqual(0);
    }
    expect(t.total).toBeGreaterThan(0);
    expect(t.ttfb).toBeLessThanOrEqual(t.total);
    expect(res.elapsed).toBeGreaterThanOrEqual(t.total);
  });
});

describe('connections', () => {
  it('reuses keep-alive connections', async () => {
    const client = createHttpClient({ baseURL: server.url });
    const before = server.connections();
    for (let i = 0; i < 5; i++) {
      await client.get('/echo');
    }
    expect(server.connections() - before).toBe(1);
    await client.close();
  });

  it('fails with NETWORK when the connection is refused', async () => {
    const closed = await startTestServer();
    const url = closed.url;
    await closed.close();
    const err = await rejection(api.get(`${url}/echo`));
    expect(err.code).toBe('NETWORK');
    expect(err.message).toMatch(/ECONNREFUSED/);
  });

  it('fails with NETWORK when the server drops the connection', async () => {
    const err = await rejection(api.get('/reset'));
    expect(err.code).toBe('NETWORK');
  });
});

describe('timeouts and abort', () => {
  it('times out while waiting for headers, with a clear message', async () => {
    const err = await rejection(api.get('/slow-headers', { query: { ms: 5000 }, timeout: 500 }));
    expect(err).toBeInstanceOf(HttpTimeoutError);
    expect(err.code).toBe('TIMEOUT');
    const timeout = err as HttpTimeoutError;
    expect(timeout.phase).toBe('response');
    expect(timeout.timeout).toBe(500);
    expect(err.message).toMatch(
      /^GET http:\/\/127\.0\.0\.1:\d+\/slow-headers\?ms=5000 timed out after 500 ms while waiting for the response headers\. Raise `timeout`/,
    );
  });

  it('times out while reading the body', async () => {
    const err = await rejection(api.get('/slow-body', { query: { ms: 5000 }, timeout: 500 }));
    expect((err as HttpTimeoutError).phase).toBe('body');
  });

  it('uses the client default timeout', async () => {
    const quick = api.extend({ timeout: 500 });
    const err = await rejection(quick.get('/slow-headers', { query: { ms: 5000 } }));
    expect((err as HttpTimeoutError).timeout).toBe(500);
  });

  it('timeout 0 disables the limit', async () => {
    const res = await api.get('/slow-headers', { query: { ms: 30 }, timeout: 0 });
    expect(res.text()).toBe('late');
  });

  it('rejects invalid timeouts', async () => {
    await expect(api.get('/echo', { timeout: -1 })).rejects.toThrow(RangeError);
    expect(() => createHttpClient({ timeout: Number.NaN })).toThrow(RangeError);
  });

  it('aborts with a signal', async () => {
    const controller = new AbortController();
    const pending = api.get('/slow-headers', { query: { ms: 5000 }, signal: controller.signal });
    setTimeout(() => {
      controller.abort();
    }, 20);
    expect((await rejection(pending)).code).toBe('ABORTED');
  });

  it('rejects at once when the signal is already aborted', async () => {
    const err = await rejection(api.get('/echo', { signal: AbortSignal.abort() }));
    expect(err.code).toBe('ABORTED');
  });
});

describe('redirects', () => {
  it('follows redirects by default and records the hops', async () => {
    const res = await api.get('/redirect', { query: { to: '/redirect?to=/echo' } });
    expect(res.status).toBe(200);
    expect(res.url).toBe(`${server.url}/echo`);
    expect(res.redirects).toEqual([
      `${server.url}/redirect?to=%2Fredirect%3Fto%3D%2Fecho`,
      `${server.url}/redirect?to=/echo`,
    ]);
  });

  it('turns POST into GET without a body on 301, 302 and 303', async () => {
    for (const status of [301, 302, 303]) {
      const echo = await api
        .post('/redirect', { query: { status, to: '/echo' }, json: { a: 1 } })
        .json<Echo>();
      expect(echo.method).toBe('GET');
      expect(echo.body).toBe('');
      expect(echo.headers['content-type']).toBeUndefined();
    }
  });

  it('keeps method and body on 307 and 308', async () => {
    for (const status of [307, 308]) {
      const echo = await api
        .post('/redirect', { query: { status, to: '/echo' }, json: { a: 1 } })
        .json<Echo>();
      expect(echo.method).toBe('POST');
      expect(echo.body).toBe('{"a":1}');
    }
  });

  it('drops credentials on a redirect to another origin', async () => {
    const other = await startTestServer();
    try {
      const echo = await api
        .get('/redirect', {
          query: { to: `${other.url}/echo` },
          headers: { authorization: 'Bearer t', cookie: 'sid=1', 'x-keep': 'k' },
        })
        .json<Echo>();
      expect(echo.headers.authorization).toBeUndefined();
      expect(echo.headers.cookie).toBeUndefined();
      expect(echo.headers['x-keep']).toBe('k');
    } finally {
      await other.close();
    }
  });

  it('keeps credentials on a same-origin redirect', async () => {
    const echo = await api
      .get('/redirect', { query: { to: '/echo' }, headers: { authorization: 'Bearer t' } })
      .json<Echo>();
    expect(echo.headers.authorization).toBe('Bearer t');
  });

  it('returns the redirect with redirect: manual', async () => {
    const res = await api.get('/redirect', { query: { to: '/echo' }, redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.header('location')).toBe('/echo');
  });

  it('fails with REDIRECT_BLOCKED with redirect: error', async () => {
    const err = await rejection(api.get('/redirect', { redirect: 'error' }));
    expect(err.code).toBe('REDIRECT_BLOCKED');
  });

  it('fails with TOO_MANY_REDIRECTS past maxRedirects', async () => {
    const err = await rejection(api.get('/loop', { maxRedirects: 3 }));
    expect(err.code).toBe('TOO_MANY_REDIRECTS');
    expect(err.message).toMatch(/more than 3 times/);
  });
});

describe('middleware', () => {
  it('runs middleware in order around the transport and lets it change the request', async () => {
    const order: string[] = [];
    const outer: Middleware = async (req, next) => {
      order.push('outer:before');
      const res = await next(req);
      order.push('outer:after');
      return res;
    };
    const inner: Middleware = async (req, next) => {
      order.push('inner:before');
      req.headers['x-added'] = 'yes';
      const res = await next(req);
      order.push('inner:after');
      return res;
    };
    const client = api.extend({ middleware: [outer, inner] });
    const echo = await client.get('/echo').json<Echo>();
    expect(echo.headers['x-added']).toBe('yes');
    expect(order).toEqual(['outer:before', 'inner:before', 'inner:after', 'outer:after']);
  });

  it('can call next more than once (retry)', async () => {
    const statuses: number[] = [];
    const retry: Middleware = async (req, next) => {
      const first = await next(req);
      statuses.push(first.status);
      if (first.status !== 503) {
        return first;
      }
      req.url = new URL(`${server.url}/status/200`);
      const second = await next(req);
      statuses.push(second.status);
      return second;
    };
    const res = await api.extend({ middleware: [retry] }).get('/status/503');
    expect(res.status).toBe(200);
    expect(statuses).toEqual([503, 200]);
  });

  it('sets content-length from a body changed by middleware', async () => {
    const rewrite: Middleware = (req, next) => {
      req.body = Buffer.from('longer body');
      return next(req);
    };
    const echo = await api
      .extend({ middleware: [rewrite] })
      .post('/echo', { body: 'x' })
      .json<Echo>();
    expect(echo.body).toBe('longer body');
  });

  it('turns a middleware that throws synchronously into a rejection', async () => {
    const broken: Middleware = () => {
      throw new Error('boom');
    };
    await expect(api.extend({ middleware: [broken] }).get('/echo')).rejects.toThrow('boom');
  });
});

describe('metrics hooks', () => {
  it('reports one record per exchange with timings, bytes, status, name and tags', async () => {
    const records: RequestMetrics[] = [];
    const client = createHttpClient({
      baseURL: server.url,
      tags: { scenario: 'checkout' },
      onMetrics: (m) => records.push(m),
    });
    await client.post('/echo', { json: { a: 1 }, name: 'create order', tags: { step: '1' } });
    await client.get('/echo');
    await client.close();

    expect(records).toHaveLength(2);
    const [first, second] = records as [RequestMetrics, RequestMetrics];
    expect(first).toMatchObject({
      name: 'create order',
      method: 'POST',
      url: `${server.url}/echo`,
      status: 200,
      error: undefined,
      redirect: false,
      socketReused: false,
      tags: { scenario: 'checkout', step: '1' },
    });
    expect(first.bytesSent).toBeGreaterThan(Buffer.byteLength('{"a":1}'));
    expect(first.bytesReceived).toBeGreaterThan(0);
    expect(first.timings.connect).toBeGreaterThan(0);
    expect(first.startTime).toBeGreaterThan(Date.now() - 60_000);
    expect(second.socketReused).toBe(true);
    expect(second.timings.connect).toBe(0);
    expect(second.tags).toEqual({ scenario: 'checkout' });
  });

  it('reports each redirect hop', async () => {
    const records: RequestMetrics[] = [];
    await api
      .extend({ onMetrics: (m) => records.push(m) })
      .get('/redirect', { query: { to: '/echo' } });
    expect(records.map((m) => [m.status, m.redirect])).toEqual([
      [302, true],
      [200, false],
    ]);
  });

  it('reports failures with the error and no status', async () => {
    const records: RequestMetrics[] = [];
    await rejection(
      api
        .extend({ onMetrics: (m) => records.push(m) })
        .get('/slow-headers', { query: { ms: 5000 }, timeout: 500 }),
    );
    expect(records).toHaveLength(1);
    expect(records[0]?.status).toBeUndefined();
    expect(records[0]?.error?.code).toBe('TIMEOUT');
  });

  it('masks secrets in the reported URL', async () => {
    const records: RequestMetrics[] = [];
    await api
      .extend({ onMetrics: (m) => records.push(m) })
      .get('/echo', { query: { token: 's3cr3t' } });
    expect(records[0]?.url).toBe(`${server.url}/echo?token=***`);
  });

  it('ignores a hook that throws and warns instead', async () => {
    const warnings: string[] = [];
    const onWarning = (w: Error): void => {
      warnings.push(w.message);
    };
    process.on('warning', onWarning);
    try {
      const client = api.extend({
        onMetrics: () => {
          throw new Error('sink down');
        },
      });
      expect((await client.get('/echo')).status).toBe(200);
      await new Promise((resolve) => setImmediate(resolve));
      expect(warnings.some((w) => w.includes('sink down'))).toBe(true);
    } finally {
      process.off('warning', onWarning);
    }
  });
});

describe('secret masking', () => {
  const secretClient = (): HttpClient =>
    api.extend({
      headers: {
        Authorization: 'Bearer abc.def.ghi',
        'X-Tenant-Secret': 'tenant-value',
        'X-Custom': 'c',
      },
      maskHeaders: ['x-custom'],
    });

  it('masks the request in responses, JSON and console output', async () => {
    const res = await secretClient().get('/echo', {
      headers: { cookie: 'sid=1' },
      query: { api_key: 'k' },
    });
    expect(res.request.headers).toMatchObject({
      authorization: 'Bearer ***',
      'x-tenant-secret': '***',
      'x-custom': '***',
      cookie: '***',
    });
    expect(res.request.url).toMatch(/\?api_key=\*\*\*$/);
    for (const text of [JSON.stringify(res), inspect(res, { depth: 5 })]) {
      expect(text).not.toContain('abc.def.ghi');
      expect(text).not.toContain('tenant-value');
      expect(text).not.toContain('sid=1');
      expect(text).not.toContain('api_key=k');
    }
  });

  it('masks set-cookie when a response is serialised', async () => {
    const res = await api.get('/cookies');
    expect(JSON.stringify(res)).not.toContain('secret-session');
    expect(res.getSetCookie()[0]).toContain('secret-session');
  });

  it('masks the prepared request when middleware logs it', async () => {
    const logged: string[] = [];
    const log: Middleware = (req, next) => {
      logged.push(inspect(req), JSON.stringify(req));
      return next(req);
    };
    await secretClient()
      .extend({ middleware: [log] })
      .get('/echo');
    expect(logged.join('\n')).not.toContain('abc.def.ghi');
    expect(logged.join('\n')).toContain('Bearer ***');
  });

  it('masks errors', async () => {
    const err = await rejection(
      secretClient().get('/slow-headers', { query: { ms: 5000, password: 'pw' }, timeout: 500 }),
    );
    expect(err.request.headers.authorization).toBe('Bearer ***');
    expect(err.message).toContain('password=***');
    expect(JSON.stringify(err.request)).not.toContain('abc.def.ghi');
  });
});

describe('extend and close', () => {
  it('shares connection pools with extended clients; close on a child closes nothing', async () => {
    const root = createHttpClient({ baseURL: server.url });
    const child = root.extend({ headers: { 'x-child': '1' } });
    const before = server.connections();
    await root.get('/echo');
    await child.get('/echo');
    await child.close();
    await root.get('/echo');
    expect(server.connections() - before).toBe(1);
    await root.close();
  });
});

describe('review fixes: headers on redirects', () => {
  it('drops a mixed-case Authorization set by middleware on a cross-origin redirect', async () => {
    const other = await startTestServer();
    try {
      const auth: Middleware = (req, next) => {
        req.headers.Authorization = 'Bearer LEAK';
        req.headers.Cookie = 'sid=LEAK';
        return next(req);
      };
      const echo = await api
        .extend({ middleware: [auth] })
        .get('/redirect', { query: { to: `${other.url}/echo` } })
        .json<Echo>();
      expect(echo.headers.authorization).toBeUndefined();
      expect(echo.headers.cookie).toBeUndefined();
    } finally {
      await other.close();
    }
  });

  it('sends mixed-case headers from middleware once, lower-cased, with the right content-length', async () => {
    const mw: Middleware = (req, next) => {
      req.headers['Content-Length'] = '999';
      req.headers['X-Mixed'] = 'm';
      return next(req);
    };
    const echo = await api
      .extend({ middleware: [mw] })
      .post('/echo', { body: 'x' })
      .json<Echo>();
    expect(echo.body).toBe('x');
    expect(echo.headers['content-length']).toBe('1');
    expect(echo.headers['x-mixed']).toBe('m');
  });

  it('keeps HEAD on a 303 redirect', async () => {
    const methods: string[] = [];
    const res = await api
      .extend({ onMetrics: (m) => methods.push(m.method) })
      .head('/redirect', { query: { status: 303, to: '/echo' } });
    expect(res.status).toBe(200);
    expect(methods).toEqual(['HEAD', 'HEAD']);
  });

  it('keeps custom masked header names on redirect hops', async () => {
    const res = await api
      .extend({ headers: { 'x-custom': 'secret-value' }, maskHeaders: ['x-custom'] })
      .get('/redirect', { query: { to: '/echo' } });
    expect(res.request.headers['x-custom']).toBe('***');
    expect(inspect(res, { depth: 5 })).not.toContain('secret-value');
  });
});

describe('review fixes: metrics for redirect failures', () => {
  const collect = (): { records: RequestMetrics[]; client: HttpClient } => {
    const records: RequestMetrics[] = [];
    return { records, client: api.extend({ onMetrics: (m) => records.push(m) }) };
  };
  const summary = (records: RequestMetrics[]): unknown[] =>
    records.map((m) => [m.status, m.redirect, m.error?.code ?? null]);

  it('reports TOO_MANY_REDIRECTS on the last hop', async () => {
    const { records, client } = collect();
    await rejection(client.get('/loop', { maxRedirects: 2 }));
    expect(summary(records)).toEqual([
      [302, true, null],
      [302, true, null],
      [302, false, 'TOO_MANY_REDIRECTS'],
    ]);
  });

  it("reports redirect: 'error' as a failure, not a successful 302", async () => {
    const { records, client } = collect();
    await rejection(client.get('/redirect', { redirect: 'error' }));
    expect(summary(records)).toEqual([[302, false, 'REDIRECT_BLOCKED']]);
  });

  it('reports a redirect to an unsupported protocol', async () => {
    const { records, client } = collect();
    const err = await rejection(client.get('/redirect', { query: { to: 'ftp://127.0.0.1/x' } }));
    expect(err.code).toBe('REDIRECT_BLOCKED');
    expect(summary(records)).toEqual([[302, false, 'REDIRECT_BLOCKED']]);
  });

  it('reports an invalid Location header', async () => {
    const { records, client } = collect();
    const err = await rejection(client.get('/redirect', { query: { to: 'http://[bad' } }));
    expect(err.code).toBe('REDIRECT_BLOCKED');
    expect(err.message).toMatch(/invalid Location header/);
    expect(summary(records)).toEqual([[302, false, 'REDIRECT_BLOCKED']]);
  });
});

describe('review fixes: stale keep-alive sockets', () => {
  // A raw server that answers the first request on each connection and then closes the
  // connection when the next request arrives, as a server does when it closes an idle
  // keep-alive socket at the moment the client reuses it.
  async function startClosingServer(): Promise<{
    url: string;
    connections: () => number;
    requests: string[];
    close: () => Promise<void>;
  }> {
    const sockets = new Set<Socket>();
    const requests: string[] = [];
    let connections = 0;
    const server = createNetServer((socket) => {
      connections++;
      sockets.add(socket);
      let answered = false;
      socket.on('error', () => undefined);
      socket.on('data', (chunk: Buffer) => {
        if (answered) {
          socket.destroy();
          return;
        }
        answered = true;
        requests.push(chunk.toString('latin1').split(' ', 1)[0] ?? '');
        socket.write('HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: keep-alive\r\n\r\nok');
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as { port: number };
    return {
      url: `http://127.0.0.1:${port}`,
      connections: () => connections,
      requests,
      close: () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => {
            resolve();
          });
        }),
    };
  }

  it('re-sends idempotent requests whose reused socket was closed by the server', async () => {
    const closing = await startClosingServer();
    const records: RequestMetrics[] = [];
    const client = createHttpClient({ baseURL: closing.url, onMetrics: (m) => records.push(m) });
    try {
      expect((await client.get('/a')).text()).toBe('ok');
      expect((await client.put('/b', { json: { n: 1 } })).text()).toBe('ok');
      expect((await client.get('/c')).text()).toBe('ok');
      expect(closing.connections()).toBe(3);
      // Each request was answered exactly once, on a fresh connection.
      expect(closing.requests).toEqual(['GET', 'PUT', 'GET']);
      expect(records.map((m) => [m.status, m.error, m.retries])).toEqual([
        [200, undefined, 0],
        [200, undefined, 1],
        [200, undefined, 1],
      ]);
    } finally {
      await client.close();
      await closing.close();
    }
  });

  // A raw server that, on the second request of a connection, reads and "commits" the
  // request and then resets the connection without answering: re-sending would submit
  // the request twice.
  async function startCommittingServer(): Promise<{
    url: string;
    commits: () => number;
    close: () => Promise<void>;
  }> {
    const sockets = new Set<Socket>();
    let commits = 0;
    const server = createNetServer((socket) => {
      sockets.add(socket);
      let requests = 0;
      socket.on('error', () => undefined);
      socket.on('data', (chunk: Buffer) => {
        if (!chunk.toString('latin1').includes('\r\n\r\n')) {
          return;
        }
        requests++;
        commits++;
        if (requests === 1) {
          socket.write('HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: keep-alive\r\n\r\nok');
        } else {
          setTimeout(() => {
            socket.resetAndDestroy();
          }, 20);
        }
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as { port: number };
    return {
      url: `http://127.0.0.1:${port}`,
      commits: () => commits,
      close: () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => {
            resolve();
          });
        }),
    };
  }

  async function postAfterWarmUp(
    options: Parameters<typeof createHttpClient>[0],
    headers?: Record<string, string>,
  ): Promise<{ result: unknown; commits: number; records: RequestMetrics[] }> {
    const committing = await startCommittingServer();
    const records: RequestMetrics[] = [];
    const client = createHttpClient({
      ...options,
      baseURL: committing.url,
      onMetrics: (m) => records.push(m),
    });
    try {
      await client.get('/warm');
      const before = committing.commits();
      let result: unknown;
      try {
        result = (await client.post('/orders', { json: { sku: 1 }, headers })).text();
      } catch (err) {
        result = err;
      }
      return { result, commits: committing.commits() - before, records: records.slice(1) };
    } finally {
      await client.close();
      await committing.close();
    }
  }

  it('does not re-send a POST by default, so it is never submitted twice', async () => {
    const { result, commits, records } = await postAfterWarmUp({});
    expect(result).toBeInstanceOf(HttpRequestError);
    expect((result as HttpRequestError).code).toBe('NETWORK');
    expect(commits).toBe(1);
    expect(records.map((m) => [m.error?.code, m.retries])).toEqual([['NETWORK', 0]]);
  });

  it('re-sends a POST that has an Idempotency-Key header', async () => {
    const { result, commits, records } = await postAfterWarmUp({}, { 'Idempotency-Key': 'k1' });
    expect(result).toBe('ok');
    expect(commits).toBe(2);
    expect(records.map((m) => [m.status, m.retries])).toEqual([[200, 1]]);
  });

  it("re-sends a POST once with retryStaleConnections: 'all'", async () => {
    const { result, commits, records } = await postAfterWarmUp({ retryStaleConnections: 'all' });
    expect(result).toBe('ok');
    expect(commits).toBe(2);
    expect(records.map((m) => [m.status, m.retries])).toEqual([[200, 1]]);
  });

  it("never re-sends with retryStaleConnections: 'none'", async () => {
    const closing = await startClosingServer();
    const client = createHttpClient({ baseURL: closing.url, retryStaleConnections: 'none' });
    try {
      await client.get('/a');
      expect((await rejection(client.get('/b'))).code).toBe('NETWORK');
    } finally {
      await client.close();
      await closing.close();
    }
  });
});

describe('review fixes: validation and URLs', () => {
  it.each([Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY])(
    'rejects maxRedirects %s',
    async (value: number) => {
      await expect(api.get('/echo', { maxRedirects: value })).rejects.toThrow(RangeError);
      expect(() => createHttpClient({ maxRedirects: value })).toThrow(
        /maxRedirects must be an integer/,
      );
    },
  );

  it('maxRedirects 0 follows no redirect', async () => {
    const err = await rejection(api.get('/redirect', { maxRedirects: 0 }));
    expect(err.code).toBe('TOO_MANY_REDIRECTS');
  });

  it('keeps the base URL query and appends the path query', async () => {
    const client = api.extend({ baseURL: `${server.url}/api?api-version=2024-01-01` });
    const echo = await client.get('/items?page=2', { query: { q: 'x' } }).json<Echo>();
    expect(echo.url).toBe('/api/items?api-version=2024-01-01&page=2&q=x');
  });

  it('joins the base URL query and the path query without re-encoding either', async () => {
    const client = api.extend({ baseURL: `${server.url}/api?filter=a%20b` });
    const echo = await client.get('/items?q=c%20d&x=*').json<Echo>();
    expect(echo.url).toBe('/api/items?filter=a%20b&q=c%20d&x=*');
  });

  it('treats only scheme:// as absolute, so colon paths join the base URL', async () => {
    const client = api.extend({ baseURL: `${server.url}/api/v1` });
    const echo = await client.post('files:batchDelete').json<Echo>();
    expect(echo.url).toBe('/api/v1/files:batchDelete');
  });
});

describe('review fixes: timeouts, listeners and timers', () => {
  it('applies one timeout budget across redirect hops', async () => {
    const err = await rejection(
      api.get('/slow-redirect', {
        query: { ms: 1000, to: '/slow-redirect?ms=1000&to=/echo' },
        timeout: 1500,
      }),
    );
    expect(err).toBeInstanceOf(HttpTimeoutError);
    expect((err as HttpTimeoutError).phase).toBe('response');
    expect(err.request.url).toMatch(/\/slow-redirect\?ms=1000&to=\/echo$/);
  });

  it('leaves no abort listeners or timers behind', async () => {
    const timers = (): number =>
      process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
    const before = timers();

    const ok = new AbortController();
    await api.get('/echo', { signal: ok.signal, timeout: 60_000 });
    expect(getEventListeners(ok.signal, 'abort')).toHaveLength(0);

    const slow = new AbortController();
    await rejection(
      api.get('/slow-headers', { query: { ms: 5000 }, timeout: 500, signal: slow.signal }),
    );
    expect(getEventListeners(slow.signal, 'abort')).toHaveLength(0);

    const aborted = new AbortController();
    const pending = api.get('/slow-headers', { query: { ms: 5000 }, signal: aborted.signal });
    setTimeout(() => {
      aborted.abort();
    }, 20);
    await rejection(pending);
    expect(getEventListeners(aborted.signal, 'abort')).toHaveLength(0);

    await new Promise((resolve) => setImmediate(resolve));
    // A leak shows up as more timers than before. Fewer is fine: timers that
    // other tests (or Vitest) created can finish while these requests run.
    expect(timers()).toBeLessThanOrEqual(before);
  });

  it('lets an extended client send after the root was closed', async () => {
    const root = createHttpClient({ baseURL: server.url });
    const child = root.extend({ headers: { 'x-child': '1' } });
    await root.get('/echo');
    await root.close();
    const echo = await child.get('/echo').json<Echo>();
    expect(echo.headers['x-child']).toBe('1');
    await root.close();
  });
});
