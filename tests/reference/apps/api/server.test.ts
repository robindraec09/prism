import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request as rawRequest } from 'node:http';
import { connect } from 'node:net';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { createHttpClient, type HttpClient } from '@prismtest/api';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AUTO_PAY_AFTER_READS } from './orders.ts';
import { startReferenceApi, type ReferenceApiServer } from './server.ts';

let server: ReferenceApiServer;
let api: HttpClient;

beforeEach(async () => {
  server = await startReferenceApi();
  api = createHttpClient({ baseURL: server.url, cookies: true });
});

afterEach(async () => {
  await api.close();
  await server.close();
});

/** Resolves when a TCP connection to the port is refused. */
function refused(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.on('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('error', () => resolve(true));
  });
}

/**
 * Starts `GET /slow?ms=20000&phase=body` and resolves once the response head arrived, so the
 * server is waiting; `ended` resolves when the server closes the connection.
 */
function slowAnswerStarted(base: string): Promise<{ ended: Promise<void> }> {
  return new Promise((resolve, reject) => {
    const req = rawRequest(`${base}/slow?ms=20000&phase=body`, (res) => {
      const ended = new Promise<void>((done) => {
        res.on('close', () => done());
        res.on('error', () => done());
      });
      res.resume();
      resolve({ ended });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('start and stop', () => {
  it('starts on a random port in under a second', async () => {
    const started = performance.now();
    const other = await startReferenceApi();
    const elapsed = performance.now() - started;
    try {
      expect(elapsed).toBeLessThan(1000);
      expect(other.port).toBeGreaterThan(0);
      expect(other.port).not.toBe(server.port);
      expect(other.url).toBe(`http://127.0.0.1:${other.port}`);
      expect(other.emulatorUrl).toBe(`http://10.0.2.2:${other.port}`);
    } finally {
      await other.close();
    }
  });

  it('stops cleanly: open keep-alive connections and a pending slow answer end, the port is free', async () => {
    const other = await startReferenceApi();
    const client = createHttpClient({ baseURL: other.url });
    await client.get('/health'); // leaves a keep-alive socket open
    const slow = await slowAnswerStarted(other.url);
    const started = performance.now();
    await other.close();
    expect(performance.now() - started).toBeLessThan(1000);
    await slow.ended;
    expect(await refused(other.port)).toBe(true);
    await other.close(); // idempotent
    await client.close();
  });

  it('runs from the command line, prints its URL and exits by itself on stdin end (no handle left)', async () => {
    const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
    const strip = process.features.typescript ? [] : ['--experimental-strip-types'];
    const child = spawn(process.execPath, [...strip, cli, '--stop-on-stdin-end'], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    const line = await new Promise<string>((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
        if (out.includes('\n')) resolve(out.split('\n')[0] ?? '');
      });
      child.on('error', reject);
      void exited.then((code) => reject(new Error(`exited early with ${String(code)}`)));
    });
    const { url, emulatorUrl, port } = JSON.parse(line) as Record<string, unknown>;
    expect(url).toBe(`http://127.0.0.1:${String(port)}`);
    expect(emulatorUrl).toBe(`http://10.0.2.2:${String(port)}`);
    const client = createHttpClient({ baseURL: String(url) });
    expect((await client.get('/health')).json()).toEqual({ status: 'ok' });
    await client.close();
    // A 20 s wait in progress: the process can exit at once only if close() cancels it.
    const slow = await slowAnswerStarted(String(url));
    const started = performance.now();
    child.stdin.end();
    expect(await exited).toBe(0);
    expect(performance.now() - started).toBeLessThan(5000);
    await slow.ended;
  });
});

describe('helpers', () => {
  it('echoes method, path, query, headers and body', async () => {
    const res = await api.put('/echo', {
      query: { a: ['1', '2'], b: 'x y' },
      body: 'hello',
      headers: { 'x-test': 't' },
    });
    expect(res.json()).toMatchObject({
      method: 'PUT',
      path: '/echo',
      query: { a: ['1', '2'], b: 'x y' },
      body: 'hello',
      bodyBytes: 5,
      headers: { 'x-test': 't' },
    });
  });

  it('answers any status, 404 and 405 with a JSON error', async () => {
    expect((await api.get('/status/418')).status).toBe(418);
    expect((await api.get('/status/204')).body.length).toBe(0);
    expect((await api.get('/status/99')).status).toBe(400);
    const missing = await api.get('/nope');
    expect(missing.status).toBe(404);
    expect(missing.json()).toEqual({ error: 'not_found', message: 'No route for GET /nope.' });
    expect((await api.get('/orders/%E0%A4%A')).status).toBe(400);
    const wrong = await api.delete('/health');
    expect(wrong.status).toBe(405);
    expect(wrong.header('allow')).toBe('GET');
  });

  it('fails /flaky the asked number of times per key, with Retry-After, then answers 200', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await api.get('/flaky', {
        query: { key: 'k1', failures: 2, status: 503, retryAfter: 1 },
      });
      statuses.push(res.status);
      if (res.status === 503) expect(res.header('retry-after')).toBe('1');
    }
    expect(statuses).toEqual([503, 503, 200, 200]);
    expect((await api.get('/flaky', { query: { key: 'k2', failures: 0 } })).json()).toEqual({
      attempt: 1,
    });
    await api.post('/reset');
    expect((await api.get('/flaky', { query: { key: 'k1', failures: 1 } })).status).toBe(503);
  });

  it('delays /slow before the headers or in the body, so client timeouts can be tested per phase', async () => {
    const quick = await api.get('/slow', { query: { ms: 10 } });
    expect(quick.json()).toEqual({ waitedMs: 10 });
    const body = await api.get('/slow', { query: { ms: 10, phase: 'body' } });
    expect(body.json()).toEqual({ waitedMs: 10 });
    const headers = api.get('/slow', { query: { ms: 5000 }, timeout: 100 });
    await expect(headers).rejects.toMatchObject({ code: 'TIMEOUT', phase: 'response' });
    const inBody = api.get('/slow', { query: { ms: 5000, phase: 'body' }, timeout: 100 });
    await expect(inBody).rejects.toMatchObject({ code: 'TIMEOUT', phase: 'body' });
    expect((await api.get('/slow', { query: { ms: 40_000 } })).status).toBe(400);
  });
});

describe('redirects', () => {
  it('follows a chain of relative redirects', async () => {
    const res = await api.get('/redirect/3');
    expect(res.status).toBe(200);
    expect(res.redirects).toHaveLength(3);
    const manual = await api.get('/redirect/2', { redirect: 'manual' });
    expect(manual.status).toBe(302);
    expect(manual.header('location')).toBe('/redirect/1');
  });

  it('redirects to local paths only, with the asked status', async () => {
    const res = await api.post('/redirect-to', {
      query: { to: '/echo', status: 307 },
      json: { a: 1 },
    });
    expect(res.json()).toMatchObject({ method: 'POST', body: '{"a":1}' });
    const see = await api.post('/redirect-to', {
      query: { to: '/echo', status: 303 },
      json: { a: 1 },
    });
    expect(see.json()).toMatchObject({ method: 'GET', body: '' });
    for (const to of ['//evil.example/x', 'http://evil.example/', '/\\evil']) {
      expect((await api.get('/redirect-to', { query: { to }, redirect: 'manual' })).status).toBe(
        400,
      );
    }
  });
});

describe('cookies and the session', () => {
  it('signs in with a form, keeps the session, and signs out', async () => {
    expect((await api.get('/me')).status).toBe(401);
    const login = await api.post('/login', {
      form: { username: 'ada', password: server.credentials.user.password },
    });
    expect(login.status).toBe(204);
    expect(login.getSetCookie()[0]).toMatch(/^sid=[\w-]+; Path=\/; HttpOnly; SameSite=Lax$/);
    expect((await api.get('/me')).json()).toEqual({ username: 'ada', via: 'session' });
    await api.post('/logout');
    expect((await api.get('/me')).status).toBe(401);
  });

  it('signs in with JSON and sets the cookie on a 303 redirect', async () => {
    const res = await api.post('/login', {
      query: { next: '/me' },
      json: { username: 'ada', password: server.credentials.user.password },
    });
    expect(res.status).toBe(200);
    expect(res.redirects).toHaveLength(1);
    expect(res.json()).toEqual({ username: 'ada', via: 'session' });
  });

  it('refuses wrong credentials and other body types', async () => {
    expect((await api.post('/login', { form: { username: 'ada', password: 'nope' } })).status).toBe(
      401,
    );
    expect((await api.post('/login', { body: 'username=ada' })).status).toBe(415);
  });

  it('sets cookies from the query and reports the cookies it gets', async () => {
    const res = await api.get('/cookies/set', { query: { theme: 'dark', lang: 'en' } });
    expect(res.json()).toEqual({ cookies: { theme: 'dark', lang: 'en' } });
    expect((await api.get('/cookies/set', { query: { 'a;b': 'x' } })).status).toBe(400);
  });
});

describe('bodies', () => {
  it('reads URL-encoded forms, repeated names as arrays', async () => {
    const res = await api.post('/form', { form: { a: '1', tag: ['x', 'y'], s: 'a b&c' } });
    expect(res.json()).toEqual({ fields: { a: '1', tag: ['x', 'y'], s: 'a b&c' } });
    expect((await api.post('/form', { json: {} })).status).toBe(415);
  });

  it('reads multipart text fields and files, with their size and SHA-256', async () => {
    const pdf = Buffer.from('%PDF-1.7 fake\r\n--not-a-boundary\r\n');
    const res = await api.post('/upload', {
      multipart: {
        title: 'Q3 "report"',
        note: ['a', 'b'],
        file: { data: pdf, filename: 'q3 "final".pdf', contentType: 'application/pdf' },
        empty: { data: Buffer.alloc(0), filename: 'empty.txt' },
      },
    });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({
      fields: { title: 'Q3 "report"', note: ['a', 'b'] },
      files: [
        {
          field: 'file',
          filename: 'q3 "final".pdf',
          contentType: 'application/pdf',
          size: pdf.length,
          sha256: createHash('sha256').update(pdf).digest('hex'),
        },
        {
          field: 'empty',
          filename: 'empty.txt',
          contentType: 'application/octet-stream',
          size: 0,
          sha256: createHash('sha256').update('').digest('hex'),
        },
      ],
    });
  });

  it('refuses broken multipart bodies and bodies over 16 MiB', async () => {
    const broken = await api.post('/upload', {
      body: '--b\r\nno headers end',
      headers: { 'content-type': 'multipart/form-data; boundary=b' },
    });
    expect(broken.status).toBe(400);
    expect(broken.json()).toMatchObject({ error: 'invalid_multipart' });
    const big = await api.post('/upload', {
      body: Buffer.alloc(16 * 1024 * 1024 + 1),
      headers: { 'content-type': 'multipart/form-data; boundary=b' },
    });
    expect(big.status).toBe(413);
  });
});

describe('orders', () => {
  it('creates, reads, lists, changes and deletes orders', async () => {
    const created = await api.post('/orders', { json: { sku: 'TSHIRT-M', qty: 2 } });
    expect(created.status).toBe(201);
    const order = created.json<{ id: string; createdAt: string }>();
    expect(created.header('location')).toBe(`/orders/${order.id}`);
    expect(order).toMatchObject({ id: '1', sku: 'TSHIRT-M', qty: 2, state: 'pending' });
    expect(Number.isNaN(Date.parse(order.createdAt))).toBe(false);

    expect((await api.patch('/orders/1', { json: { qty: 3 } })).json()).toMatchObject({ qty: 3 });
    expect((await api.put('/orders/1', { json: { sku: 'MUG', qty: 1 } })).json()).toMatchObject({
      sku: 'MUG',
      qty: 1,
    });
    await api.post('/orders', { json: { sku: 'CAP', qty: 1 } });
    expect((await api.get('/orders')).json<{ items: unknown[] }>().items).toHaveLength(2);
    expect(
      (await api.get('/orders', { query: { limit: 1 } })).json<{ items: unknown[] }>().items,
    ).toHaveLength(1);
    expect((await api.delete('/orders/1')).status).toBe(204);
    expect((await api.get('/orders/1')).status).toBe(404);
    expect((await api.delete('/orders/1')).status).toBe(404);
  });

  it(`pays a pending order on its read number ${AUTO_PAY_AFTER_READS}, so a retrying assertion can wait for it`, async () => {
    await api.post('/orders', { json: { sku: 'TSHIRT-M', qty: 2 } });
    const states: string[] = [];
    for (let i = 0; i < AUTO_PAY_AFTER_READS + 1; i++) {
      states.push((await api.get('/orders/1')).json<{ state: string }>().state);
    }
    expect(states).toEqual(['pending', 'pending', 'paid', 'paid']);
    expect(
      (await api.get('/orders', { query: { state: 'paid' } })).json<{ items: unknown[] }>().items,
    ).toHaveLength(1);
    expect((await api.patch('/orders/1', { json: { qty: 1 } })).status).toBe(409);
    expect((await api.post('/orders/1/cancel')).status).toBe(409);
  });

  it('pays and cancels explicitly', async () => {
    await api.post('/orders', { json: { sku: 'A', qty: 1 } });
    await api.post('/orders', { json: { sku: 'B', qty: 1 } });
    expect((await api.post('/orders/1/pay')).json()).toMatchObject({ state: 'paid' });
    expect((await api.post('/orders/2/cancel')).json()).toMatchObject({ state: 'cancelled' });
    expect((await api.post('/orders/2/pay')).status).toBe(409);
    expect((await api.post('/orders/9/pay')).status).toBe(404);
  });

  it('returns the first order again for a repeated Idempotency-Key', async () => {
    const first = await api.post('/orders', {
      json: { sku: 'A', qty: 1 },
      headers: { 'idempotency-key': 'k' },
    });
    const again = await api.post('/orders', {
      json: { sku: 'A', qty: 1 },
      headers: { 'idempotency-key': 'k' },
    });
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.json()).toEqual(first.json());
  });

  it('refuses invalid input with a message naming the problem', async () => {
    const cases: [unknown, string][] = [
      [{ sku: 'TSHIRT-M' }, '`qty`'],
      [{ sku: 'lower', qty: 1 }, '`sku`'],
      [{ sku: 'A', qty: 0 }, '`qty`'],
      [{ sku: 'A', qty: 1.5 }, '`qty`'],
      [{ sku: 'A', qty: 1, extra: true }, '`extra`'],
      [[1], 'JSON object'],
    ];
    for (const [json, mention] of cases) {
      const res = await api.post('/orders', { json });
      expect(res.status).toBe(400);
      expect(res.json<{ message: string }>().message).toContain(mention);
    }
    expect(
      (
        await api.post('/orders', { body: '{', headers: { 'content-type': 'application/json' } })
      ).json(),
    ).toEqual({
      error: 'invalid_json',
      message: 'The body is not valid JSON.',
    });
    expect((await api.post('/orders', { body: 'x' })).status).toBe(415);
  });

  it('resets its state with POST /reset and reset()', async () => {
    await api.post('/orders', { json: { sku: 'A', qty: 1 } });
    server.reset();
    expect((await api.get('/orders')).json()).toEqual({ items: [] });
    expect((await api.post('/orders', { json: { sku: 'A', qty: 1 } })).json()).toMatchObject({
      id: '1',
    });
  });
});

describe('CORS and host names', () => {
  it('allows loopback and 10.0.2.2 origins with credentials, and answers preflights', async () => {
    for (const origin of [
      'http://localhost:5173',
      'http://127.0.0.1:8080',
      'http://10.0.2.2:8080',
    ]) {
      const res = await api.get('/health', { headers: { origin } });
      expect(res.header('access-control-allow-origin')).toBe(origin);
      expect(res.header('access-control-allow-credentials')).toBe('true');
    }
    const preflight = await api.options('/orders', {
      headers: {
        origin: 'http://localhost:5173',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.header('access-control-allow-headers')).toBe('content-type');
    const foreign = await api.get('/health', { headers: { origin: 'https://evil.example' } });
    expect(foreign.header('access-control-allow-origin')).toBeUndefined();
  });

  it('builds URLs from the Host header, so they work through 10.0.2.2', async () => {
    const body = await new Promise<string>((resolve, reject) => {
      const req = rawRequest(
        `${server.url}/openapi.json`,
        { headers: { host: `10.0.2.2:${server.port}` } },
        (res) => {
          let text = '';
          res.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
          res.on('end', () => resolve(text));
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect((JSON.parse(body) as { servers: unknown }).servers).toEqual([
      { url: server.emulatorUrl },
    ]);
  });

  it('listens on another host when asked', async () => {
    const all = await startReferenceApi({ host: '0.0.0.0' });
    try {
      const client = createHttpClient({ baseURL: all.url });
      expect(all.url).toBe(`http://127.0.0.1:${all.port}`);
      expect((await client.get('/health')).status).toBe(200);
      await client.close();
    } finally {
      await all.close();
    }
  });
});
