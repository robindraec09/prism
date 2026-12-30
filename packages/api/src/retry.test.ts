import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createHttpClient, type HttpClient } from './client.js';
import { HttpRequestError } from './errors.js';
import { parseRetryAfter, retry, type RetryEvent, type RetryOptions } from './retry.js';
import { startHandlerServer, type HandlerServer } from './test-utils/server.js';
import type { Middleware, RequestMetrics } from './types.js';

/**
 * A local server whose answers are scripted per path: each request takes the next step
 * (the last one repeats). A step is a status with optional headers, `reset` (destroy the
 * socket before answering) or `hang` (never answer).
 */
type Step = number | { status: number; headers?: Record<string, string> } | 'reset' | 'hang';

let server: HandlerServer;
let scripts: Map<string, Step[]>;
let seen: { method: string; path: string; authorization: string | undefined; body: string }[];
let clients: HttpClient[];

beforeEach(async () => {
  scripts = new Map();
  seen = [];
  clients = [];
  server = await startHandlerServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      seen.push({
        method: req.method ?? '',
        path,
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      const steps = scripts.get(path) ?? [200];
      const step = (steps.length > 1 ? steps.shift() : steps[0]) as Step;
      if (step === 'reset') {
        req.socket.destroy();
        return;
      }
      if (step === 'hang') return;
      const { status, headers } = typeof step === 'number' ? { status: step, headers: {} } : step;
      res.writeHead(status, { 'content-type': 'text/plain', ...headers });
      res.end(`status ${status}`);
    });
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(clients.map((c) => c.close()));
  await server.close();
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function client(options: RetryOptions = {}, more: Middleware[] = []): HttpClient {
  const records: RequestMetrics[] = [];
  const c = createHttpClient({
    baseURL: server.url,
    // Tiny delays keep tests fast; tests of the delays set their own.
    middleware: [retry({ baseDelayMs: 1, maxDelayMs: 5, ...options }), ...more],
    onMetrics: (m) => records.push(m),
  });
  clients.push(c);
  return Object.assign(c, { records });
}

function recordsOf(c: HttpClient): RequestMetrics[] {
  return (c as HttpClient & { records: RequestMetrics[] }).records;
}

describe('retry()', () => {
  it('retries a GET answered 503 and returns the 200, with the attempts in metrics and reports', async () => {
    scripts.set('/orders', [503, 200]);
    const api = client();
    const res = await api.get('/orders');
    expect(res.status).toBe(200);
    expect(res.attempt).toBe(2);
    expect(seen.map((s) => s.path)).toEqual(['/orders', '/orders']);
    expect(recordsOf(api).map((m) => [m.status, m.attempt, m.error])).toEqual([
      [503, 1, undefined],
      [200, 2, undefined],
    ]);
    expect(res.request.attempt).toBe(2);
    expect((JSON.parse(JSON.stringify(res)) as { request: { attempt: number } }).request).toEqual(
      expect.objectContaining({ method: 'GET', attempt: 2 }),
    );
    // A first-attempt answer does not mention attempts in its serialised request.
    const once = await api.get('/other');
    expect(once.attempt).toBe(1);
    expect(once.request).not.toHaveProperty('attempt');
  });

  it('retries the idempotent methods by default, for each default status', async () => {
    const api = client();
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'] as const) {
      for (const status of [408, 429, 500, 502, 503, 504]) {
        scripts.set(`/${method}/${status}`, [status, 204]);
        const res = await api.request(`/${method}/${status}`, { method });
        expect([method, status, res.status, res.attempt]).toEqual([method, status, 204, 2]);
      }
    }
    // Other statuses are answers, not failures.
    for (const status of [400, 401, 404, 409, 501]) {
      scripts.set(`/no/${status}`, [status, 204]);
      expect((await api.get(`/no/${status}`)).status).toBe(status);
    }
  });

  it('does not retry POST or PATCH unless opted in', async () => {
    scripts.set('/orders', [503]);
    const api = client();
    const res = await api.post('/orders', { json: { sku: 'A' } });
    expect([res.status, res.attempt, seen.length]).toEqual([503, 1, 1]);
    await api.patch('/orders', { json: { qty: 2 } });
    expect(seen).toHaveLength(2);

    // Per request: an Idempotency-Key makes a POST safe to send again.
    seen = [];
    scripts.set('/orders', [503, 201]);
    const keyed = await api.post('/orders', {
      json: { sku: 'A' },
      headers: { 'Idempotency-Key': 'k-1' },
    });
    expect([keyed.status, keyed.attempt]).toEqual([201, 2]);
    expect(seen.map((s) => s.body)).toEqual(['{"sku":"A"}', '{"sku":"A"}']);

    // Per client: listing the method.
    seen = [];
    scripts.set('/orders', [503, 201]);
    const listed = await client({ methods: ['get', 'post'] }).post('/orders', { json: {} });
    expect([listed.status, listed.attempt]).toEqual([201, 2]);
    // `methods` replaces the default list.
    scripts.set('/items', [503, 200]);
    expect((await client({ methods: ['POST'] }).get('/items')).status).toBe(503);
  });

  it('honours Retry-After in seconds, and as an HTTP date (fake timers)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-30T12:00:00Z'));
    const events: RetryEvent[] = [];
    let waiting = deferred();
    const api = client({
      onRetry: (e) => {
        events.push(e);
        waiting.resolve();
      },
    });

    scripts.set('/busy', [{ status: 503, headers: { 'retry-after': '2' } }, 200]);
    const pending = api.get('/busy');
    await waiting.promise;
    expect(events[0]).toMatchObject({ delayMs: 2_000, reason: 'retry-after', status: 503 });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(seen).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).status).toBe(200);
    expect(seen).toHaveLength(2);

    waiting = deferred();
    vi.setSystemTime(new Date('2026-12-30T12:00:00Z'));
    scripts.set('/limited', [
      { status: 429, headers: { 'retry-after': 'Wed, 30 Dec 2026 12:00:05 GMT' } },
      200,
    ]);
    const limited = api.get('/limited');
    await waiting.promise;
    expect(events[1]).toMatchObject({ delayMs: 5_000, reason: 'retry-after', status: 429 });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(seen).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect((await limited).attempt).toBe(2);
  });

  it('returns the response when Retry-After asks for too long, and can ignore Retry-After', async () => {
    scripts.set('/later', [{ status: 503, headers: { 'retry-after': '3600' } }, 200]);
    const res = await client().get('/later');
    expect([res.status, res.attempt, seen.length]).toEqual([503, 1, 1]);

    const events: RetryEvent[] = [];
    scripts.set('/soon', [{ status: 503, headers: { 'retry-after': '1' } }, 200]);
    const short = await client({ maxRetryAfterMs: 500 }).get('/soon');
    expect(short.status).toBe(503);
    scripts.set('/soon', [{ status: 503, headers: { 'retry-after': '3600' } }, 200]);
    const ignored = await client({
      respectRetryAfter: false,
      jitter: 'none',
      onRetry: (e) => events.push(e),
    }).get('/soon');
    expect(ignored.status).toBe(200);
    expect(events.map((e) => [e.reason, e.delayMs])).toEqual([['backoff', 1]]);
  });

  it('backs off exponentially, capped, with full jitter by default', async () => {
    const delays = async (options: RetryOptions): Promise<number[]> => {
      const events: RetryEvent[] = [];
      scripts.set('/down', [503]);
      const res = await client({ maxRetries: 5, ...options, onRetry: (e) => events.push(e) }).get(
        '/down',
      );
      expect([res.status, res.attempt]).toEqual([503, 6]);
      return events.map((e) => e.delayMs);
    };
    expect(await delays({ baseDelayMs: 2, maxDelayMs: 10, jitter: 'none' })).toEqual([
      2, 4, 8, 10, 10,
    ]);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(await delays({ baseDelayMs: 2, maxDelayMs: 10 })).toEqual([1, 2, 4, 5, 5]);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    expect(await delays({ baseDelayMs: 2, maxDelayMs: 10, jitter: 'full' })).toEqual([
      0, 0, 0, 0, 0,
    ]);
  });

  it('gives up after maxRetries: the last response is returned, the last error thrown', async () => {
    scripts.set('/down', [503]);
    const api = client({ maxRetries: 2 });
    const res = await api.get('/down');
    expect([res.status, res.attempt, seen.length]).toEqual([503, 3, 3]);

    scripts.set('/broken', ['reset']);
    const broken = client({ maxRetries: 2 });
    const error = (await broken.get('/broken').catch((e: unknown) => e)) as HttpRequestError;
    expect(error).toBeInstanceOf(HttpRequestError);
    expect(error.code).toBe('NETWORK');
    expect(error.request.attempt).toBe(3);
    // Every failed attempt is one record with its error.
    expect(recordsOf(broken).map((m) => [m.attempt, m.error?.code])).toEqual([
      [1, 'NETWORK'],
      [2, 'NETWORK'],
      [3, 'NETWORK'],
    ]);
    expect((await client({ maxRetries: 0 }).get('/down')).attempt).toBe(1);
  });

  it('retries network errors and timeouts, each attempt with the full timeout', async () => {
    scripts.set('/flaky', ['reset', 200]);
    expect((await client().get('/flaky')).attempt).toBe(2);

    scripts.set('/slow', ['hang', 200]);
    const res = await client().get('/slow', { timeout: 200 });
    expect([res.status, res.attempt]).toEqual([200, 2]);

    // Only the listed codes.
    scripts.set('/flaky', ['reset', 200]);
    await expect(client({ errorCodes: ['TIMEOUT'] }).get('/flaky')).rejects.toMatchObject({
      code: 'NETWORK',
    });
  });

  it('stops waiting when the request signal aborts, and never retries an abort', async () => {
    scripts.set('/busy', [{ status: 503, headers: { 'retry-after': '30' } }, 200]);
    const controller = new AbortController();
    const api = client({ onRetry: () => controller.abort(new Error('test over')) });
    const error = (await api
      .get('/busy', { signal: controller.signal })
      .catch((e: unknown) => e)) as HttpRequestError;
    expect(error.code).toBe('ABORTED');
    expect(error.message).toBe(
      `GET ${server.url}/busy was aborted by its signal while waiting 30000 ms to retry.`,
    );
    expect((error.cause as Error).message).toBe('test over');
    expect(seen).toHaveLength(1);

    scripts.set('/hang', ['hang', 200]);
    const stop = new AbortController();
    const hanging = client().get('/hang', { signal: stop.signal });
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    stop.abort();
    await expect(hanging).rejects.toMatchObject({ code: 'ABORTED' });
    expect(seen).toHaveLength(2);
  });

  it("masks the client's own maskHeaders in onRetry, shouldRetry and the abort error", async () => {
    scripts.set('/busy', [{ status: 503, headers: { 'retry-after': '30' } }, 200]);
    const controller = new AbortController();
    const seenRequests: string[] = [];
    const api = createHttpClient({
      baseURL: server.url,
      maskHeaders: ['x-customer'],
      middleware: [
        retry({
          shouldRetry: (ctx) => {
            seenRequests.push(JSON.stringify(ctx.request));
            return undefined;
          },
          onRetry: (e) => {
            seenRequests.push(JSON.stringify(e.request));
            controller.abort(new Error('test over'));
          },
        }),
      ],
    });
    clients.push(api);
    const error = (await api
      .get('/busy', { signal: controller.signal, headers: { 'x-customer': 'TOPSECRET' } })
      .catch((e: unknown) => e)) as HttpRequestError;
    expect(error.code).toBe('ABORTED');
    expect(seenRequests).toHaveLength(2);
    for (const request of [...seenRequests, JSON.stringify(error), JSON.stringify(error.request)]) {
      expect(request).not.toContain('TOPSECRET');
      expect(request).toContain('"x-customer":"***"');
    }
  });

  it('does not re-send a body that can be read only once', async () => {
    scripts.set('/upload', [503, 200]);
    const api = client({ methods: ['PUT'] });
    const res = await api.put('/upload', {
      multipart: { file: { data: Readable.from([Buffer.from('once')]), filename: 'a.txt' } },
    });
    expect([res.status, res.attempt, seen.length]).toEqual([503, 1, 1]);
    // A replayable body is sent again in full.
    scripts.set('/upload', [503, 200]);
    const again = await api.put('/upload', {
      multipart: { file: { data: () => Readable.from([Buffer.from('twice')]), filename: 'a.txt' } },
    });
    expect(again.attempt).toBe(2);
    expect(seen.slice(1).every((s) => s.body.includes('twice'))).toBe(true);
  });

  it('gives middleware after it fresh headers on each attempt', async () => {
    let token = 0;
    // Like the auth helpers: a header already on the request wins.
    const auth: Middleware = (req, next) => {
      req.headers.authorization ??= `Bearer t${++token}`;
      return next(req);
    };
    scripts.set('/me', [401, 503, 200]);
    const res = await client({ statusCodes: [401, 503] }, [auth]).get('/me');
    expect(res.attempt).toBe(3);
    expect(seen.map((s) => s.authorization)).toEqual(['Bearer t1', 'Bearer t2', 'Bearer t3']);
  });

  it('lets shouldRetry override the rules, and passes other errors through', async () => {
    scripts.set('/orders', [409, 201]);
    const contexts: unknown[] = [];
    const res = await client({
      shouldRetry: (ctx) => {
        contexts.push([ctx.attempt, ctx.status, ctx.request.method]);
        return ctx.status === 409 ? true : undefined;
      },
    }).post('/orders', { json: {} });
    expect([res.status, res.attempt]).toEqual([201, 2]);
    // Asked after every attempt but the last, successes included.
    expect(contexts).toEqual([
      [1, 409, 'POST'],
      [2, 201, 'POST'],
    ]);

    scripts.set('/down', [503, 200]);
    expect((await client({ shouldRetry: () => false }).get('/down')).status).toBe(503);

    const boom: Middleware = () => Promise.reject(new TypeError('bug'));
    let calls = 0;
    const counted: Middleware = (req, next) => {
      calls++;
      return boom(req, next);
    };
    await expect(client({}, [counted]).get('/x')).rejects.toThrow('bug');
    expect(calls).toBe(1);
  });

  it('refuses invalid options', () => {
    const bad: [unknown, RegExp][] = [
      [null, /takes an options object/],
      [{ maxRetries: -1 }, /maxRetries must be an integer from 0 to 100/],
      [{ maxRetries: 1.5 }, /maxRetries/],
      [{ baseDelayMs: Number.NaN }, /baseDelayMs must be a finite number/],
      [{ maxDelayMs: -1 }, /maxDelayMs/],
      [{ maxRetryAfterMs: Infinity }, /maxRetryAfterMs/],
      [{ jitter: 'half' }, /jitter must be 'full' or 'none'/],
      [{ methods: 'GET' }, /methods must be an array/],
      [{ statusCodes: [99] }, /statusCodes must be an array of status codes/],
      [{ errorCodes: [1] }, /errorCodes must be an array/],
      [{ onRetry: 1 }, /onRetry must be a function/],
    ];
    for (const [options, message] of bad) {
      expect(() => retry(options as RetryOptions)).toThrow(message);
    }
  });
});

describe('parseRetryAfter', () => {
  it('reads delay-seconds and HTTP dates', () => {
    const now = Date.parse('2026-12-30T12:00:00Z');
    expect(parseRetryAfter('120', now)).toBe(120_000);
    expect(parseRetryAfter(' 0 ', now)).toBe(0);
    expect(parseRetryAfter('Wed, 30 Dec 2026 12:01:00 GMT', now)).toBe(60_000);
    expect(parseRetryAfter('Wednesday, 30-Dec-26 12:00:10 GMT', now)).toBe(10_000);
    // A date in the past means now.
    expect(parseRetryAfter('Tue, 29 Dec 2026 12:00:00 GMT', now)).toBe(0);
    for (const bad of [undefined, '', '-1', '1.5', 'soon', '2026-12-30']) {
      expect(parseRetryAfter(bad, now)).toBeUndefined();
    }
  });
});
