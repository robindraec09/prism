import { createServer as createNetServer, type AddressInfo } from 'node:net';

import {
  PrismAssertionError,
  PrismError,
  by,
  registerSecret,
  setAutoWaitDefaults,
  type DriverSession,
} from '@prismtest/core';
import { afterAll, afterEach, beforeAll, describe, expect as vexpect, it, vi } from 'vitest';

import { createHttpClient, type HttpClient } from './client.js';
import { HttpRequestError } from './errors.js';
import { expect } from './expect.js';
import type { HttpResponse } from './response.js';
import { startHandlerServer, type HandlerServer } from './test-utils/server.js';

let server: HandlerServer;
let client: HttpClient;
let url = '';
/** Requests per path, so tests can make a resource change state after N reads. */
const hits = new Map<string, number>();

beforeAll(async () => {
  server = await startHandlerServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const n = (hits.get(path) ?? 0) + 1;
    hits.set(path, n);
    switch (path) {
      case '/order': {
        // Paid from the third read on.
        res.writeHead(200, { 'content-type': 'application/json', 'x-request': String(n) });
        res.end(
          JSON.stringify({
            id: 'ord_1',
            state: n >= 3 ? 'paid' : 'pending',
            items: [{ sku: 'TSHIRT-M', qty: 2 }],
          }),
        );
        return;
      }
      case '/missing':
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"error":"not found"}');
        return;
      case '/created':
        res.writeHead(201, {
          'content-type': 'application/json; charset=utf-8',
          location: '/order',
        });
        res.end('{"id":"ord_2"}');
        return;
      case '/cookies':
        res.writeHead(200, [
          ['set-cookie', 'a=1'],
          ['set-cookie', 'b=2; HttpOnly'],
        ]);
        res.end();
        return;
      case '/html':
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<p>secret-in-html</p>');
        return;
      case '/hang':
        return; // never answers
      case '/login':
        res.writeHead(200, [
          ['content-type', 'application/json'],
          ['set-cookie', 'sid=s3ss10n-cookie-value; Path=/; HttpOnly'],
          ['set-cookie', 'theme=dark'],
          ['x-auth-token', 'tok-header-value'],
          ['x-acme', 'acme-header-value'],
          ['x-plain', 'a'],
        ]);
        res.end(
          JSON.stringify({
            access_token: 'jwt-body-value',
            user: { name: 'ada', password: 'pw-body-value' },
            sessionCount: 3,
          }),
        );
        return;
      default:
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ path }));
    }
  });
  url = server.url;
  client = createHttpClient({ baseURL: url });
});

afterAll(async () => {
  await client.close();
  await server.close();
});

afterEach(() => {
  hits.clear();
  vi.useRealTimers();
});

/** A TCP server that destroys every connection it accepts, and counts them. */
async function startDropServer(): Promise<{
  url: string;
  connections(): number;
  close(): Promise<void>;
}> {
  let connections = 0;
  const dropper = createNetServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => {
    dropper.listen(0, '127.0.0.1', resolve);
  });
  const { port } = dropper.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    connections: () => connections,
    close: () =>
      new Promise<void>((resolve, reject) => {
        dropper.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function failure(promise: Promise<void>): Promise<PrismAssertionError> {
  const error: unknown = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  vexpect(error).toBeInstanceOf(PrismAssertionError);
  return error as PrismAssertionError;
}

describe('expect(response): one check', () => {
  it('checks the status of a response or a pending request', async () => {
    const res = await client.get('/created');
    await expect(res).toHaveStatus(201);
    await expect(res).toHaveStatus('2xx');
    await expect(res).not.toHaveStatus(200);
    await expect(client.get('/missing')).toHaveStatus('4xx');
    await expect(client.get('/missing')).not.toHaveStatus('2xx');
  });

  it('fails with expected and received, and suggests the retrying form', async () => {
    const e = await failure(expect(client.get('/missing')).toHaveStatus(200));
    vexpect(e.message).toBe(
      `expect(GET ${url}/missing).toHaveStatus(200) failed. Expected: status 200. Received: status 404 (Not Found). ` +
        'This checked one response. To send the request again until it passes, pass a function: expect(() => api.get(…)).toHaveStatus(200).',
    );
    vexpect(e.code).toBe('assertion-failed');
    vexpect([e.matcher, e.negated, e.expected, e.actual]).toEqual([
      'toHaveStatus',
      false,
      200,
      404,
    ]);
    vexpect(e.details).toMatchObject({ status: 404, attempts: 1, url: `${url}/missing` });

    const not = await failure(expect(client.get('/missing')).not.toHaveStatus('4xx'));
    vexpect(not.message).toContain(
      '.not.toHaveStatus("4xx") failed. Expected: not status 4xx. Received: status 404 (Not Found).',
    );
    vexpect(not.negated).toBe(true);
  });

  it('rejects invalid arguments at once', async () => {
    const res = await client.get('/order');
    await vexpect(expect(res).toHaveStatus(42)).rejects.toThrow(
      "toHaveStatus() needs a status code (100 to 999) or a class such as '2xx', but got 42.",
    );
    await vexpect(expect(res).toHaveStatus(200, { timeoutMs: -1 })).rejects.toThrow(
      'expect() option timeoutMs must be a finite number',
    );
    await vexpect(expect(res).toRespondWithin(Number.NaN)).rejects.toThrow(
      'toRespondWithin() needs a finite number of milliseconds >= 0, but got NaN.',
    );
    await vexpect(
      expect(Promise.resolve(42) as unknown as Promise<HttpResponse>).toHaveStatus(200),
    ).rejects.toThrow(
      "expect() needs a response, a pending request such as api.get('/x'), or a function that sends one, but got 42.",
    );
  });

  it('passes a request error of a pending request through', async () => {
    const down = createHttpClient({ baseURL: 'http://127.0.0.1:1' });
    await vexpect(expect(down.get('/x')).toHaveStatus(200)).rejects.toBeInstanceOf(
      HttpRequestError,
    );
  });
});

describe('header matchers', () => {
  it('checks presence, exact values and patterns, case-insensitively', async () => {
    const res = await client.get('/created');
    await expect(res).toHaveHeader('Location');
    await expect(res).toHaveHeader('location', '/order');
    await expect(res).toHaveHeader('content-type', /application\/json/g);
    await expect(res).toHaveHeader('content-type', /application\/json/g); // no lastIndex leak
    await expect(res).not.toHaveHeader('x-powered-by');
    await expect(res).not.toHaveHeader('location', '/other');
    await expect(await client.get('/cookies')).toHaveHeader('set-cookie', 'a=1\nb=2; HttpOnly');
  });

  it('explains a missing or different header', async () => {
    const res = await client.get('/created');
    const missing = await failure(expect(res).toHaveHeader('etag'));
    vexpect(missing.message).toContain('Expected: header "etag". Received: no "etag" header.');
    const different = await failure(expect(res).toHaveHeader('location', '/x'));
    vexpect(different.message).toContain(
      `toHaveHeader("location", "/x") failed. Expected: header "location" = "/x". Received: "location: /order".`,
    );
    vexpect(different.actual).toBe('/order');
  });
});

describe('toHaveJsonPath', () => {
  it('checks presence, deep equality and patterns', async () => {
    const res = await client.get('/order');
    await expect(res).toHaveJsonPath('$.id');
    await expect(res).toHaveJsonPath('$.id', 'ord_1');
    await expect(res).toHaveJsonPath('id', /^ord_\d$/);
    await expect(res).toHaveJsonPath('$.items', [{ sku: 'TSHIRT-M', qty: 2 }]);
    await expect(res).toHaveJsonPath('$.items[0].qty', 2);
    await expect(res).not.toHaveJsonPath('$.items[0].qty', '2'); // strict
    await expect(res).not.toHaveJsonPath('$.error');
    await expect(res).toHaveJsonPath('$', {
      id: 'ord_1',
      state: 'pending',
      items: [{ sku: 'TSHIRT-M', qty: 2 }],
    });
  });

  it('shows the value found, or the deepest path that exists', async () => {
    const res = await client.get('/order');
    const wrong = await failure(expect(res).toHaveJsonPath('$.state', 'paid'));
    vexpect(wrong.message).toContain(
      `toHaveJsonPath("$.state", "paid") failed. Expected: $.state = "paid". Received: $.state = "pending".`,
    );
    vexpect([wrong.expected, wrong.actual]).toEqual(['paid', 'pending']);
    const missing = await failure(expect(res).toHaveJsonPath('$.items[3].sku'));
    vexpect(missing.message).toContain(
      'Expected: a value at $.items[3].sku. Received: nothing at $.items[3].sku ($.items exists).',
    );
  });

  it('fails on a body that is not JSON, with and without .not', async () => {
    const html = await client.get('/html');
    for (const assertion of [
      expect(html).toHaveJsonPath('$.a'),
      expect(html).not.toHaveJsonPath('$.a'),
    ]) {
      const e = await failure(assertion);
      vexpect(e.message).toContain(
        'Received: the body is not JSON (content-type text/html, 21 bytes), so it cannot be checked (fails with and without .not).',
      );
      vexpect(e.message).not.toContain('secret-in-html');
    }
    const discarded = await client.get('/order', { responseBody: 'discard' });
    vexpect((await failure(expect(discarded).toHaveJsonPath('$.id'))).message).toContain(
      "the body was discarded (responseBody: 'discard')",
    );
  });

  it('rejects a malformed path', async () => {
    await vexpect(expect(await client.get('/order')).toHaveJsonPath('$..id')).rejects.toThrow(
      'Invalid JSON path "$..id"',
    );
  });

  it('masks registered secrets in the message and the values', async () => {
    registerSecret('ord_1');
    const e = await failure(expect(await client.get('/order')).toHaveJsonPath('$.id', 'ord_2'));
    vexpect(e.message).toContain('Received: $.id = "***".');
    vexpect(e.actual).toBe('***');
  });
});

describe('toMatchSchema', () => {
  const schema = {
    type: 'object',
    required: ['id', 'state'],
    properties: {
      id: { type: 'string' },
      state: { enum: ['pending', 'paid'] },
      total: { type: 'number' },
    },
  };

  it('passes a matching body and lists schema errors otherwise', async () => {
    const res = await client.get('/order');
    await expect(res).toMatchSchema(schema);
    await expect(res).not.toMatchSchema({ ...schema, required: ['total'] });
    const e = await failure(
      expect(res).toMatchSchema({
        ...schema,
        required: ['total'],
        properties: { ...schema.properties, id: { type: 'number' } },
      }),
    );
    vexpect(e.message).toContain(
      'toMatchSchema(schema) failed. Expected: a body matching the schema. Received: 2 schema errors: ' +
        '$: Instance does not have required property "total".; $.id: Instance type "string" is invalid. Expected "number"..',
    );
    vexpect(e.actual).toEqual([
      '$: Instance does not have required property "total".',
      '$.id: Instance type "string" is invalid. Expected "number".',
    ]);
    vexpect(e.details?.['schemaErrors']).toHaveLength(2);
  });

  it('fails on a body that is not JSON, also under .not', async () => {
    await failure(expect(await client.get('/html')).not.toMatchSchema(schema));
  });
});

describe('toRespondWithin', () => {
  it('compares the elapsed time', async () => {
    const res = await client.get('/order');
    await expect(res).toRespondWithin(10_000);
    const e = await failure(expect(res).toRespondWithin(0));
    vexpect(e.message).toMatch(
      /Expected: a response within 0ms\. Received: a response after \d+ms\./,
    );
    vexpect(e.actual).toBe(Math.round(res.elapsed * 1000) / 1000);
  });
});

describe('expect(send): retries', () => {
  it('sends the request again until the assertion passes, with the core back-off', async () => {
    let calls = 0;
    await expect((signal) => {
      calls++;
      return client.get('/order', { signal });
    }).toHaveJsonPath('$.state', 'paid');
    vexpect(calls).toBe(3);
    vexpect(hits.get('/order')).toBe(3);
  });

  it('fails after the timeout with the last response, the time waited and the number of requests', async () => {
    const e = await failure(
      expect(() => client.get('/missing')).toHaveStatus(200, { timeoutMs: 120 }),
    );
    vexpect(e.message).toMatch(
      new RegExp(
        `^expect\\(GET ${url}/missing\\)\\.toHaveStatus\\(200\\) failed after \\d+ms \\(timeout 120ms, (\\d+) requests\\)\\. Expected: status 200\\. Received: status 404 \\(Not Found\\)\\.$`,
      ),
    );
    const attempts = e.details?.['attempts'] as number;
    // 0, 50 ms pauses fit in 120 ms; then a last request at the deadline.
    vexpect(attempts).toBeGreaterThanOrEqual(3);
    vexpect(hits.get('/missing')).toBe(attempts);
    vexpect(e.details).toMatchObject({ timeoutMs: 120, status: 404 });
  });

  it('uses the expect timeout of the auto-wait defaults', async () => {
    const previous = setAutoWaitDefaults({ expectTimeoutMs: 0 });
    try {
      const e = await failure(expect(() => client.get('/missing')).toHaveStatus(200));
      vexpect(e.message).toContain('(timeout 0ms, 1 request)');
    } finally {
      setAutoWaitDefaults(previous);
    }
  });

  it('retries requests that fail without a response, and reports the last error', async () => {
    // A server that accepts each connection and destroys it at once: every request fails
    // fast without a response on every OS. A connect to a closed port is no substitute:
    // Windows retries the SYN before reporting ECONNREFUSED, which can take longer than
    // the whole timeout, so only one request would fit.
    const dropper = await startDropServer();
    const down = createHttpClient({ baseURL: dropper.url });
    try {
      let calls = 0;
      await expect(() => (++calls < 3 ? down.get('/x') : client.get('/order'))).toHaveStatus(200);
      vexpect(calls).toBe(3);
      vexpect(dropper.connections()).toBe(2);

      // The deadline is measured with Date, so the clock is frozen and only the requests
      // move it, 25 ms each; the back-off pauses use the real setTimeout and do not move it.
      // So the count depends on the 25 ms step alone, not on how fast the machine runs the
      // test or on the back-off schedule (packages/core/src/wait/act.test.ts pins that, in
      // "backs off 0, 50, 100, 250, 500 ms"). On the wall clock, one event-loop stall past
      // 60 ms during the first request (a busy CI runner; Windows is the worst) ends the
      // wait after that request, which is correct but leaves nothing to count (P0-36). The
      // requests and connection drops stay real.
      const before = dropper.connections();
      let sent = 0;
      let e: PrismAssertionError;
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
      try {
        e = await failure(
          expect(() => {
            sent++;
            vi.advanceTimersByTime(25);
            return down.get('/x');
          }).toHaveStatus(200, { timeoutMs: 60 }),
        );
      } finally {
        vi.useRealTimers();
      }
      // Requests 1 and 2 end at 25 and 50 ms, before the 60 ms deadline; request 3 starts at
      // 50 ms and ends past the deadline, at 75 ms, so the wait ends there.
      vexpect(e.details).toMatchObject({ attempts: 3, elapsedMs: 75, timeoutMs: 60 });
      vexpect(sent).toBe(3);
      vexpect(dropper.connections() - before).toBe(3);
      vexpect(e.message).toMatch(
        new RegExp(
          `^expect\\(request\\)\\.toHaveStatus\\(200\\) failed after 75ms \\(timeout 60ms, 3 requests\\)\\. Received: no response; the last request failed: GET ${dropper.url}/x .*\\. Check that the server is running and reachable\\.$`,
        ),
      );
      vexpect(e.details?.['lastError']).toMatchObject({
        name: 'HttpRequestError',
        code: 'NETWORK',
      });
    } finally {
      await down.close();
      await dropper.close();
    }
  });

  it('rethrows other errors from the function at once', async () => {
    let calls = 0;
    const bug = new TypeError('oops');
    await vexpect(
      expect(() => {
        calls++;
        throw bug;
      }).toHaveStatus(200),
    ).rejects.toBe(bug);
    vexpect(calls).toBe(1);
    await vexpect(expect(() => Promise.resolve('nope' as never)).toHaveStatus(200)).rejects.toThrow(
      'The function passed to expect() must return a response, for example () => api.get(\'/orders/1\'), but it returned "nope".',
    );
  });

  it('aborts a request still running at the deadline through the signal it passed', async () => {
    const started = Date.now();
    const e = await failure(
      expect((signal) => client.get('/hang', { signal })).toHaveStatus(200, { timeoutMs: 0 }),
    );
    // A request started at the deadline still gets 1 s.
    vexpect(Date.now() - started).toBeGreaterThanOrEqual(950);
    vexpect(e.details?.['lastError']).toMatchObject({ code: 'ABORTED' });
    vexpect(e.details?.['attempts']).toBe(1);
  });

  it('stops waiting for a function that ignores the signal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const assertion = failure(
      expect(() => new Promise<HttpResponse>(() => undefined)).toHaveStatus(200, { timeoutMs: 0 }),
    );
    await vi.advanceTimersByTimeAsync(3_000);
    const e = await assertion;
    vexpect(e.message).toContain(
      'Received: no response; the last request failed: the request did not settle within 2.0s after expect() aborted it. Pass the signal on to the request',
    );
  });

  it('is cancelled by its signal, also while a request is running', async () => {
    const controller = new AbortController();
    const pending = expect((signal) => client.get('/hang', { signal })).toHaveStatus(200, {
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    controller.abort();
    const error: unknown = await pending.catch((err: unknown) => err);
    vexpect(error).toBeInstanceOf(PrismError);
    vexpect((error as PrismError).code).toBe('cancelled');
    vexpect((error as PrismError).message).toMatch(
      /^expect\(request\)\.toHaveStatus\(200\) was cancelled after \d+ms \(1 attempt\): its AbortSignal fired\. Nothing more was tried\.$/,
    );
    await vexpect(
      expect(await client.get('/order')).toHaveStatus(200, { signal: AbortSignal.abort() }),
    ).rejects.toThrow('was cancelled');
  });

  it('stops waiting for a pending request when its signal aborts', async () => {
    const controller = new AbortController();
    const hanging = client.get('/hang', { timeout: 300 });
    const pending = expect(hanging).toHaveStatus(200, { signal: controller.signal });
    controller.abort();
    const error: unknown = await pending.catch((err: unknown) => err);
    vexpect((error as PrismError).code).toBe('cancelled');
    vexpect((error as PrismError).message).toMatch(
      /^expect\(request\)\.toHaveStatus\(200\) was cancelled after \d+ms/,
    );
    // The request itself is left to its own timeout and signal.
    await vexpect(hanging).rejects.toBeInstanceOf(HttpRequestError);
  });
});

describe('masking of cookies, tokens and secret-looking JSON', () => {
  it('masks sensitive header values in the message, expected and actual, keeping cookie names', async () => {
    const res = await client.get('/login');
    const cookie = await failure(expect(res).toHaveHeader('set-cookie', 'sid=other-value'));
    vexpect(cookie.message).toContain(
      'toHaveHeader("set-cookie", "sid=***") failed. Expected: header "set-cookie" = "sid=***". ' +
        'Received: "set-cookie: sid=***; Path=/; HttpOnly\ntheme=***" (value masked).',
    );
    vexpect(cookie.actual).toBe('sid=***; Path=/; HttpOnly\ntheme=***');
    vexpect(cookie.expected).toBe('sid=***');
    vexpect(JSON.stringify(cookie)).not.toContain('s3ss10n');
    vexpect(cookie.message).not.toContain('other-value');

    const token = await failure(expect(res).not.toHaveHeader('x-auth-token'));
    vexpect(token.message).toContain('Received: "x-auth-token: ***" (value masked).');
    vexpect(token.actual).toBe('***');

    // A name masked through the client's maskHeaders is masked here too.
    const acme = createHttpClient({ baseURL: url, maskHeaders: ['x-acme'] });
    const own = await failure(expect(acme.get('/login')).toHaveHeader('x-acme', /nope/));
    await acme.close();
    vexpect(own.message).toContain('Received: "x-acme: ***" (value masked).');
    vexpect(own.message).not.toContain('acme-header-value');
    // A header that is not sensitive stays readable, and passing checks still compare the real value.
    await expect(res).toHaveHeader('x-auth-token', 'tok-header-value');
    vexpect((await failure(expect(res).toHaveHeader('x-plain', 'b'))).actual).toBe('a');
  });

  it('masks JSON values under secret-looking keys, but keeps numbers', async () => {
    const res = await client.get('/login');
    const direct = await failure(expect(res).toHaveJsonPath('$.access_token', 'other-jwt'));
    vexpect(direct.message).toContain(
      'toHaveJsonPath("$.access_token", "***") failed. Expected: $.access_token = "***". Received: $.access_token = "***".',
    );
    vexpect([direct.expected, direct.actual]).toEqual(['***', '***']);
    const whole = await failure(expect(res).not.toHaveJsonPath('$.user'));
    vexpect(whole.actual).toEqual({ name: 'ada', password: '***' });
    const all = await failure(expect(res).toHaveJsonPath('$', {}));
    vexpect(all.actual).toEqual({
      access_token: '***',
      user: { name: 'ada', password: '***' },
      sessionCount: 3,
    });
    vexpect(JSON.stringify(all)).not.toMatch(/jwt-body-value|pw-body-value/);
    // The comparison itself uses the real values.
    await expect(res).toHaveJsonPath('$.access_token', 'jwt-body-value');
  });
});

describe('one expect for locators and responses', () => {
  it('hands sessions and bound locators to core', () => {
    const session = {} as DriverSession;
    const a = expect(session, by.text('Saved'));
    const b = expect({ session, locator: by.text('Saved') });
    vexpect(typeof a.toBeVisible).toBe('function');
    vexpect(typeof b.toHaveText).toBe('function');
    vexpect(() => expect(session as never)).toThrow('expect() needs a locator');
  });
});
