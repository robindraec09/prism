import { inspect } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { isHostOnlyCookie } from '@prismtest/core';

import { createHttpClient, type HttpClient } from './client.js';
import { CookieJar } from './cookies.js';
import {
  ApiSession,
  applySession,
  exportSession,
  importSession,
  readSession,
  type SessionCookie,
} from './session.js';
import { startHandlerServer, type HandlerServer } from './test-utils/server.js';

let server: HandlerServer | undefined;
const clients: HttpClient[] = [];

afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients.length = 0;
  await server?.close();
  server = undefined;
});

async function loginServer(): Promise<HandlerServer> {
  server = await startHandlerServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(204, [
        ['set-cookie', 'sid=session-value-42; Path=/; HttpOnly; SameSite=Lax'],
        ['set-cookie', 'theme=dark; Domain=127.0.0.1; Max-Age=3600'],
      ]);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(req.headers.cookie ?? '');
  });
  return server;
}

describe('exportSession / importSession', () => {
  it('moves a logged-in session from one client to another', async () => {
    const { url } = await loginServer();
    const a = createHttpClient({ baseURL: url, cookies: true });
    const b = createHttpClient({ baseURL: url, cookies: true });
    clients.push(a, b);
    await a.post('/login');
    const session = exportSession(a);
    expect(session.cookies.map((c) => c.name)).toEqual(['sid', 'theme']);
    expect(session.cookies[0]).toEqual({
      name: 'sid',
      value: 'session-value-42',
      domain: '127.0.0.1',
      hostOnly: true,
      path: '/',
      secure: false,
      httpOnly: true,
      sameSite: 'Lax',
    });
    expect(session.cookies[1]?.expires).toBeGreaterThan(Date.now());
    expect(Object.isFrozen(session.cookies[0])).toBe(true);

    expect(importSession(b, session)).toBe(2);
    expect(await b.get('/me').text()).toBe('sid=session-value-42; theme=dark');
  });

  it('masks cookie values in JSON and console output', async () => {
    const session = new ApiSession([
      { name: 'sid', value: 'very-secret-sid', domain: '.Shop.Test' },
    ]);
    expect(JSON.stringify(session)).not.toContain('very-secret-sid');
    expect(inspect(session)).not.toContain('very-secret-sid');
    expect(inspect(session)).toContain("value: '***'");
    // A leading dot without hostOnly is a domain cookie (core's isHostOnlyCookie), as in drivers.
    expect(session.cookies[0]).toMatchObject({ domain: 'shop.test', hostOnly: false, path: '/' });
  });

  it('reads a leading dot on domain as drivers do: a domain cookie unless hostOnly says so', () => {
    const cookies: SessionCookie[] = [
      { name: 'dotted', value: '1', domain: '.shop.test' },
      { name: 'dottedHost', value: '2', domain: '.shop.test', hostOnly: true },
      { name: 'plain', value: '3', domain: 'shop.test' },
      { name: 'plainDomain', value: '4', domain: 'shop.test', hostOnly: false },
    ];
    const jar = new CookieJar();
    expect(importSession(jar, cookies)).toBe(4);
    const expected = cookies.map((c) => ({ name: c.name, hostOnly: isHostOnlyCookie(c) }));
    expect(expected.map((c) => c.hostOnly)).toEqual([false, true, true, false]);
    for (const session of [new ApiSession(cookies), exportSession(jar)]) {
      expect(session.cookies.map((c) => ({ name: c.name, hostOnly: c.hostOnly }))).toEqual(
        expected,
      );
    }
    expect(jar.getCookieHeader('https://m.shop.test/')).toBe('dotted=1; plainDomain=4');
  });

  it('imports browser cookies with domain, path, Secure and expiry, and skips invalid or expired ones', () => {
    const jar = new CookieJar();
    const cookies: SessionCookie[] = [
      { name: 'sid', value: 'abc1', domain: 'shop.test', secure: true, httpOnly: true },
      { name: 'wide', value: 'w', domain: '.shop.test', hostOnly: false, path: '/app' },
      { name: 'old', value: 'x', domain: 'shop.test', expires: Date.now() - 1000 },
      { name: 'bad', value: 'x', domain: 'a b' },
      { name: '', value: 'x', domain: 'shop.test' },
    ];
    expect(importSession(jar, cookies)).toBe(2);
    expect(jar.getCookieHeader('https://shop.test/app/x')).toBe('wide=w; sid=abc1');
    expect(jar.getCookieHeader('https://m.shop.test/app/')).toBe('wide=w');
    expect(jar.getCookieHeader('http://shop.test/')).toBeUndefined(); // Secure
  });

  it('skips cookies whose fields would inject attributes into the Set-Cookie line', () => {
    const jar = new CookieJar();
    const cookies: SessionCookie[] = [
      { name: 'a', value: 'x; Domain=evil.test', domain: 'shop.test' },
      { name: 'b', value: 'x\r\nSet-Cookie: c=1', domain: 'shop.test' },
      { name: 'c;d', value: 'x', domain: 'shop.test' },
      { name: 'e\n', value: 'x', domain: 'shop.test' },
      { name: 'f=g', value: 'x', domain: 'shop.test' },
      { name: 'h', value: 'x', domain: 'shop.test', path: '/; Domain=evil.test' },
      { name: 'i', value: 'x\0y', domain: 'shop.test' },
      { name: 'j', value: 'x', domain: 'shop.test', sameSite: 'Lax; Secure' as never },
      { name: 'ok', value: 'fine', domain: 'shop.test' },
    ];
    expect(importSession(jar, cookies)).toBe(1);
    expect(jar.all().map((c) => c.name)).toEqual(['ok']);
  });

  it('needs a client with cookies on', () => {
    expect(() => exportSession(createHttpClient())).toThrow(
      'exportSession() needs a client with cookies on, but this client has none.',
    );
  });
});

describe('applySession / readSession', () => {
  const session = new ApiSession([{ name: 'sid', value: 'abcd', domain: 'localhost' }]);

  it('sets cookies through setCookies on the target or on its session', async () => {
    const received: (readonly SessionCookie[])[] = [];
    const store = {
      setCookies: (c: readonly SessionCookie[]) => {
        received.push(c);
        return Promise.resolve();
      },
      getCookies: () =>
        Promise.resolve([{ name: 'ui', value: 'from-browser', domain: 'localhost' }]),
    };
    await applySession(store, session);
    await applySession({ session: store }, session); // an App
    expect(received).toEqual([session.cookies, session.cookies]);
    const read = await readSession({ session: store });
    expect(read.cookies[0]).toMatchObject({ name: 'ui', value: 'from-browser', hostOnly: true });
  });

  it('rejects with unsupported for an app whose driver has no cookie support', async () => {
    const app = { session: { tap: () => Promise.resolve() } };
    await expect(applySession(app, session)).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringContaining(
        'applySession() needs an app whose driver can set cookies, and this one cannot. The web driver can; native apps cannot yet',
      ) as unknown,
    });
    await expect(readSession(app)).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringContaining(
        'readSession() needs an app whose driver can read cookies',
      ) as unknown,
    });
    await expect(readSession({ setCookies: () => Promise.resolve() })).rejects.toThrow(
      'readSession() needs a target with getCookies()',
    );
  });
});
