import { readdirSync } from 'node:fs';
import { request } from 'node:http';
import { join, relative, sep } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  MAX_BYTES,
  parseMultipartFiles,
  patternBytes,
  PUBLIC_DIR,
  REPORT_CSV,
  SESSION_COOKIE,
  startReferenceWebApp,
  TEST_USER,
  type ReferenceWebApp,
} from './server.mjs';

/** Every file under public/, as URL paths (`/frames/level-2.html`). */
function publicPaths(): string[] {
  return readdirSync(PUBLIC_DIR, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map(
      (entry) =>
        `/${relative(PUBLIC_DIR, join(entry.parentPath, entry.name)).split(sep).join('/')}`,
    )
    .sort();
}

/** A GET with the path sent exactly as given (fetch would normalise `..` away). */
function rawGet(origin: string, path: string): Promise<number> {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, method: 'GET' }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

/** The `prism_session=…` pair from a sign-in response. */
function sessionCookie(response: Response): string {
  const header = response.headers.get('set-cookie') ?? '';
  const pair = header.split(';')[0] ?? '';
  expect(pair.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
  return pair;
}

async function signIn(origin: string): Promise<string> {
  const response = await fetch(`${origin}/api/sign-in`, {
    method: 'POST',
    body: new URLSearchParams(TEST_USER),
  });
  expect(response.status).toBe(200);
  return sessionCookie(response);
}

describe('reference web app server', () => {
  let app: ReferenceWebApp;
  beforeAll(async () => {
    app = await startReferenceWebApp();
  });
  afterAll(async () => {
    await app.close();
  });

  it('serves two origins on different hosts, so they are different sites', () => {
    const a = new URL(app.originA);
    const b = new URL(app.originB);
    expect(a.hostname).toBe('127.0.0.1');
    expect(b.hostname).toBe('localhost');
    expect(a.port).not.toBe(b.port);
    expect(app.url('/frames.html')).toBe(`${app.originA}/frames.html`);
    expect(app.url('frames.html', 'b')).toBe(`${app.originB}/frames.html`);
  });

  it('serves every file of public/ on both origins with its content type', async () => {
    const paths = publicPaths();
    expect(paths).toContain('/index.html');
    for (const origin of [app.originA, app.originB]) {
      for (const path of paths) {
        const response = await fetch(`${origin}${path}`);
        expect(response.status, `${origin}${path}`).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        const type = response.headers.get('content-type') ?? '';
        if (path.endsWith('.html')) expect(type).toBe('text/html; charset=utf-8');
        if (path.endsWith('.js')) expect(type).toBe('text/javascript; charset=utf-8');
        await response.arrayBuffer();
      }
      expect(await (await fetch(`${origin}/`)).text()).toContain(
        '<title>Prism reference app</title>',
      );
    }
  });

  it('tells pages both origins and the API origin in /config.js', async () => {
    const text = await (await fetch(`${app.originB}/config.js`)).text();
    const json = /Object\.freeze\((.*)\);/.exec(text)?.[1];
    expect(JSON.parse(json ?? 'null')).toEqual({
      originA: app.originA,
      originB: app.originB,
      apiOrigin: null,
      ordersPath: '/orders',
    });
  });

  it('answers 404 outside public/ and for unknown files, whatever the encoding', async () => {
    for (const path of [
      '/../server.mjs',
      '/%2e%2e/server.mjs',
      '/files/..%2f..%2fserver.mjs',
      '/files/%2e%2e%5c..%5cserver.mjs',
      '/nope.html',
      '/files',
      '/README.md',
    ]) {
      expect(await rawGet(app.originA, path), path).toBe(404);
    }
    expect(await rawGet(app.originA, '/%E0%A4%A')).toBe(400);
    expect((await fetch(`${app.originA}/index.html`, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`${app.originA}/api/nope`)).status).toBe(404);
  });

  it('signs in with the test account, per origin, and signs out', async () => {
    const wrong = await fetch(`${app.originA}/api/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'prism', password: 'nope' }),
    });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: 'Wrong user name or password' });

    const json = await fetch(`${app.originA}/api/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(TEST_USER),
    });
    expect(json.status).toBe(200);
    expect(json.headers.get('set-cookie')).toMatch(/; Path=\/; HttpOnly; SameSite=Lax$/);

    const cookie = await signIn(app.originA);
    const me = await fetch(`${app.originA}/api/session`, { headers: { cookie } });
    expect(await me.json()).toEqual({ user: 'prism' });
    expect((await fetch(`${app.originA}/api/session`)).status).toBe(401);

    const out = await fetch(`${app.originA}/api/sign-out`, { method: 'POST', headers: { cookie } });
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await fetch(`${app.originA}/api/session`, { headers: { cookie } })).status).toBe(401);
  });

  it('lists and adds orders for a signed-in user, with delay, failure and empty modes', async () => {
    expect((await fetch(`${app.originA}/api/orders`)).status).toBe(401);
    const cookie = await signIn(app.originB);
    const list = await fetch(`${app.originB}/api/orders`, { headers: { cookie } });
    const { orders } = (await list.json()) as { orders: { id: number; item: string }[] };
    expect(orders.map((o) => o.id)).toEqual([1001, 1002, 1003]);
    expect(orders[0]).toEqual({ id: 1001, item: 'Blue mug', quantity: 2, status: 'shipped' });

    const bad = await fetch(`${app.originB}/api/orders`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ item: '', quantity: 0 }),
    });
    expect(bad.status).toBe(400);
    const added = await fetch(`${app.originB}/api/orders`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ item: 'Pen', quantity: 3 }),
    });
    expect(added.status).toBe(201);
    expect(await added.json()).toEqual({
      id: 1004,
      item: 'Pen',
      quantity: 3,
      status: 'processing',
    });

    const started = performance.now();
    const slow = await fetch(`${app.originB}/api/orders?delay=150&empty=1`, {
      headers: { cookie },
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(140);
    expect(await slow.json()).toEqual({ orders: [] });
    expect((await fetch(`${app.originB}/api/orders?fail=1`, { headers: { cookie } })).status).toBe(
      500,
    );
  });

  it('reports the files of a multipart upload', async () => {
    const form = new FormData();
    form.append('single', new Blob(['hello'], { type: 'text/plain' }), 'hello.txt');
    form.append('several', new Blob([new Uint8Array(1000)]), 'a.bin');
    form.append('several', new Blob(['x\r\n--not-a-boundary\r\n']), 'tricky.txt');
    form.append('note', 'not a file');
    form.append('hidden', new Blob([]), '');
    const response = await fetch(`${app.originA}/api/upload`, { method: 'POST', body: form });
    expect(await response.json()).toEqual({
      files: [
        { field: 'single', name: 'hello.txt', size: 5, type: 'text/plain' },
        { field: 'several', name: 'a.bin', size: 1000, type: 'application/octet-stream' },
        { field: 'several', name: 'tricky.txt', size: 21, type: 'application/octet-stream' },
      ],
    });
    const notMultipart = await fetch(`${app.originA}/api/upload`, { method: 'POST', body: 'x' });
    expect(notMultipart.status).toBe(500);
  });

  it('answers a body over MAX_BYTES with 413 and closes the connection', async () => {
    const big = new Uint8Array(MAX_BYTES + 1);
    const upload = await fetch(`${app.originA}/api/upload`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=x' },
      body: big,
    });
    expect(upload.status).toBe(413);
    expect(upload.headers.get('connection')).toBe('close');
    expect(await upload.json()).toEqual({
      error: `The request body is over ${String(MAX_BYTES)} bytes.`,
    });
    const signIn = await fetch(`${app.originA}/api/sign-in`, { method: 'POST', body: big });
    expect(signIn.status).toBe(413);
    // The server still answers afterwards.
    expect((await fetch(`${app.originA}/index.html`)).status).toBe(200);
  });

  it('serves the downloads with the names and sizes the README gives', async () => {
    const report = await fetch(`${app.originA}/download/report.csv`);
    expect(report.headers.get('content-disposition')).toBe('attachment; filename="report.csv"');
    expect(await report.text()).toBe(REPORT_CSV);
    expect(Buffer.byteLength(REPORT_CSV)).toBe(66);

    const large = await fetch(`${app.originA}/download/large.bin`);
    expect(Buffer.from(await large.arrayBuffer()).equals(patternBytes(1024 * 1024))).toBe(true);
    const small = await fetch(`${app.originA}/download/large.bin?size=300`);
    const bytes = new Uint8Array(await small.arrayBuffer());
    expect([bytes.length, bytes[255], bytes[256], bytes[299]]).toEqual([300, 255, 0, 43]);
    for (const size of ['-1', '1.5', String(MAX_BYTES + 1), 'x']) {
      expect((await fetch(`${app.originA}/download/large.bin?size=${size}`)).status).toBe(400);
    }

    const started = performance.now();
    const slow = await fetch(`${app.originA}/download/slow.txt?ms=150`);
    expect(Buffer.byteLength(await slow.text())).toBe(35);
    expect(performance.now() - started).toBeGreaterThanOrEqual(140);

    const unicode = await fetch(`${app.originA}/download/unicode.txt`);
    expect(unicode.headers.get('content-disposition')).toBe(
      `attachment; filename="resume.txt"; filename*=UTF-8''r%C3%A9sum%C3%A9.txt`,
    );
    expect((await unicode.arrayBuffer()).byteLength).toBe(15);

    const notes = await fetch(`${app.originA}/files/notes.txt`);
    expect((await notes.arrayBuffer()).byteLength).toBe(49);
    expect((await fetch(`${app.originA}/download/nope`)).status).toBe(404);
  });
});

describe('startReferenceWebApp', () => {
  it('starts in under a second and frees both ports on close', async () => {
    const started = performance.now();
    const app = await startReferenceWebApp();
    expect(performance.now() - started).toBeLessThan(1_000);
    expect((await fetch(`${app.originB}/index.html`)).status).toBe(200);
    await Promise.all([app.close(), app.close()]);
    await expect(fetch(`${app.originA}/`)).rejects.toThrow();
    await expect(fetch(`${app.originB}/`)).rejects.toThrow();
  });

  it('cancels pending ?delay= and ?ms= waits on close, so no timer outlives it', async () => {
    const app = await startReferenceWebApp();
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const slow = [
        fetch(`${app.originA}/api/orders?delay=10000`).catch((e: unknown) => e),
        fetch(`${app.originB}/download/slow.txt?ms=10000`).catch((e: unknown) => e),
      ];
      const waits = (): ReturnType<typeof setTimeout>[] =>
        setSpy.mock.calls.flatMap((call, i) =>
          call[1] === 10_000
            ? [setSpy.mock.results[i]?.value as ReturnType<typeof setTimeout>]
            : [],
        );
      await vi.waitFor(() => expect(waits()).toHaveLength(2), { timeout: 5_000 });
      for (const timer of waits()) expect(timer.hasRef()).toBe(false);
      const started = performance.now();
      await app.close();
      // Both requests end with the server, not 10 s later.
      for (const result of await Promise.all(slow)) expect(result).toBeInstanceOf(Error);
      expect(performance.now() - started).toBeLessThan(2_000);
      const cleared = clearSpy.mock.calls.map(([timer]) => timer);
      for (const timer of waits()) expect(cleared).toContain(timer);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
      await app.close();
    }
  });

  it('takes fixed ports, host names and an API origin', async () => {
    const free = await startReferenceWebApp();
    const portA = Number(new URL(free.originA).port);
    const portB = Number(new URL(free.originB).port);
    await free.close();
    const app = await startReferenceWebApp({
      portA,
      portB,
      hostnameA: '127.0.0.1',
      hostnameB: '127.0.0.1',
      apiOrigin: 'http://127.0.0.1:9/',
      ordersPath: '/me/orders',
    });
    try {
      expect(app.originA).toBe(`http://127.0.0.1:${String(portA)}`);
      expect(app.originB).toBe(`http://127.0.0.1:${String(portB)}`);
      expect(app.apiOrigin).toBe('http://127.0.0.1:9');
      expect(await (await fetch(`${app.originB}/config.js`)).text()).toContain(
        '"apiOrigin":"http://127.0.0.1:9","ordersPath":"/me/orders"',
      );
      // A taken port fails the start and leaves nothing listening.
      await expect(startReferenceWebApp({ portA })).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      await app.close();
    }
  });

  it('refuses an API origin that is not an origin, and an orders path that is not a path', async () => {
    await expect(startReferenceWebApp({ apiOrigin: 'http://127.0.0.1:9/orders' })).rejects.toThrow(
      /apiOrigin must be an origin/,
    );
    for (const ordersPath of ['orders', '//evil.test/orders']) {
      await expect(startReferenceWebApp({ ordersPath })).rejects.toThrow(
        /ordersPath must be a path/,
      );
    }
  });
});

describe('parseMultipartFiles', () => {
  it('reads each file part and ignores fields, empty names and the epilogue', () => {
    const body = Buffer.from(
      [
        'preamble',
        '--b',
        'Content-Disposition: form-data; name="f"; filename="one.txt"',
        'Content-Type: text/plain',
        '',
        'abc',
        '--b',
        'Content-Disposition: form-data; name="field"',
        '',
        'value',
        '--b',
        'Content-Disposition: form-data; name="g"; filename=""',
        '',
        '',
        '--b--',
        'epilogue',
      ].join('\r\n'),
    );
    expect(parseMultipartFiles(body, 'b')).toEqual([
      { field: 'f', name: 'one.txt', size: 3, type: 'text/plain' },
    ]);
    expect(parseMultipartFiles(Buffer.from('no boundary here'), 'b')).toEqual([]);
  });
});
