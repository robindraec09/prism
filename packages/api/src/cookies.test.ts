import { inspect } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { maskSecrets } from '@prismtest/core';

import {
  CookieJar,
  createHttpClient,
  expect as apiExpect,
  exportSession,
  HttpRequestError,
  type RequestMetrics,
} from './index.js';
import { failure } from './test-utils/failure.js';
import { startHandlerServer, type HandlerServer } from './test-utils/server.js';

const T0 = Date.parse('2030-01-01T00:00:00Z');

function jarAt(start = T0): { jar: CookieJar; advance(ms: number): void } {
  let now = start;
  return {
    jar: new CookieJar({ now: () => now }),
    advance(ms) {
      now += ms;
    },
  };
}

const names = (jar: CookieJar, url: string): string[] => jar.getCookies(url).map((c) => c.name);

describe('CookieJar parsing (RFC 6265)', () => {
  it('stores a cookie with its attributes', () => {
    const { jar } = jarAt();
    expect(
      jar.setCookie(
        'sid=abc123; Path=/; Domain=example.com; Secure; HttpOnly; SameSite=Strict; Max-Age=60',
        'https://www.example.com/login',
      ),
    ).toBe(true);
    const [cookie] = jar.getCookies('https://example.com/');
    expect(cookie).toMatchObject({
      name: 'sid',
      value: 'abc123',
      domain: 'example.com',
      hostOnly: false,
      path: '/',
      expires: T0 + 60_000,
      secure: true,
      httpOnly: true,
      sameSite: 'Strict',
    });
  });

  it('keeps values with "=" and trims whitespace; ignores pairs without "=" or name', () => {
    const { jar } = jarAt();
    jar.setCookie(' token = a=b=c ; Path=/', 'http://h.test/');
    expect(jar.getCookieHeader('http://h.test/')).toBe('token=a=b=c');
    expect(jar.setCookie('novalue', 'http://h.test/')).toBe(false);
    expect(jar.setCookie('=x', 'http://h.test/')).toBe(false);
    expect(jar.setCookie('a=b\u0001c', 'http://h.test/')).toBe(false);
    expect(jar.setCookie(`big=${'x'.repeat(5000)}`, 'http://h.test/')).toBe(false);
  });

  it('makes cookies without Domain host-only', () => {
    const { jar } = jarAt();
    jar.setCookie('a=1', 'http://example.com/');
    expect(names(jar, 'http://example.com/')).toEqual(['a']);
    expect(names(jar, 'http://sub.example.com/')).toEqual([]);
  });

  it('sends Domain cookies to subdomains, but not to other domains', () => {
    const { jar } = jarAt();
    jar.setCookie('a=1; Domain=.Example.COM', 'http://example.com/');
    expect(names(jar, 'http://a.b.example.com/')).toEqual(['a']);
    expect(names(jar, 'http://notexample.com/')).toEqual([]);
  });

  it('refuses a Domain the host is not in, and single-label parents', () => {
    const { jar } = jarAt();
    expect(jar.setCookie('a=1; Domain=other.com', 'http://example.com/')).toBe(false);
    expect(jar.setCookie('a=1; Domain=com', 'http://example.com/')).toBe(false);
    expect(jar.setCookie('a=1; Domain=sub.example.com', 'http://example.com/')).toBe(false);
  });

  it('treats IP hosts as host-only, with no parent domains', () => {
    const { jar } = jarAt();
    expect(jar.setCookie('a=1; Domain=0.0.1', 'http://127.0.0.1/')).toBe(false);
    expect(jar.setCookie('a=1; Domain=127.0.0.1', 'http://127.0.0.1/')).toBe(true);
    expect(jar.getCookies('http://127.0.0.1/')[0]?.hostOnly).toBe(true);
    expect(names(jar, 'http://127.0.0.2/')).toEqual([]);
    jar.setCookie('v6=1', 'http://[::1]:8080/');
    expect(names(jar, 'http://[::1]/')).toEqual(['v6']);
  });

  it('uses the default path and matches paths on segment boundaries', () => {
    const { jar } = jarAt();
    jar.setCookie('d=1', 'http://h.test/account/settings');
    jar.setCookie('p=1; Path=/api', 'http://h.test/');
    jar.setCookie('bad=1; Path=relative', 'http://h.test/x/y');
    expect(jar.getCookies('http://h.test/account/x')[0]?.path).toBe('/account');
    expect(names(jar, 'http://h.test/account')).toEqual(['d']);
    expect(names(jar, 'http://h.test/accounts')).toEqual([]);
    expect(names(jar, 'http://h.test/api/v1')).toEqual(['p']);
    expect(names(jar, 'http://h.test/apiv1')).toEqual([]);
    expect(jar.getCookies('http://h.test/x/z').find((c) => c.name === 'bad')?.path).toBe('/x');
  });

  it('orders cookies by longer path first, then by creation', () => {
    const { jar } = jarAt();
    jar.setCookie('root=1; Path=/', 'http://h.test/');
    jar.setCookie('deep=1; Path=/a/b', 'http://h.test/');
    jar.setCookie('mid=1; Path=/a', 'http://h.test/');
    jar.setCookie('root2=1; Path=/', 'http://h.test/');
    expect(jar.getCookieHeader('http://h.test/a/b/c')).toBe('deep=1; mid=1; root=1; root2=1');
  });

  it('expires cookies by Max-Age and Expires, with Max-Age winning', () => {
    const { jar, advance } = jarAt();
    jar.setCookie('m=1; Max-Age=10', 'http://h.test/');
    jar.setCookie('e=1; Expires=Tue, 01 Jan 2030 00:00:20 GMT', 'http://h.test/');
    jar.setCookie('both=1; Expires=Tue, 01 Jan 2030 01:00:00 GMT; Max-Age=5', 'http://h.test/');
    jar.setCookie('session=1; Expires=not a date', 'http://h.test/');
    expect(names(jar, 'http://h.test/').sort()).toEqual(['both', 'e', 'm', 'session']);
    advance(5_000);
    expect(names(jar, 'http://h.test/').sort()).toEqual(['e', 'm', 'session']);
    advance(5_000);
    expect(names(jar, 'http://h.test/').sort()).toEqual(['e', 'session']);
    advance(10_000);
    expect(names(jar, 'http://h.test/')).toEqual(['session']);
    expect(jar.size).toBe(1);
  });

  it('deletes a cookie with Max-Age=0 or a past Expires', () => {
    const { jar } = jarAt();
    jar.setCookie('a=1', 'http://h.test/');
    jar.setCookie('b=1', 'http://h.test/');
    expect(jar.setCookie('a=; Max-Age=0', 'http://h.test/')).toBe(true);
    expect(jar.setCookie('b=; Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'http://h.test/')).toBe(true);
    expect(jar.getCookieHeader('http://h.test/')).toBeUndefined();
    expect(jar.size).toBe(0);
  });

  it('replaces a cookie with the same name, domain and path, keeping its order', () => {
    const { jar } = jarAt();
    jar.setCookie('a=1', 'http://h.test/');
    jar.setCookie('b=1', 'http://h.test/');
    jar.setCookie('a=2', 'http://h.test/');
    expect(jar.getCookieHeader('http://h.test/')).toBe('a=2; b=1');
    expect(jar.size).toBe(2);
  });

  it('sends Secure cookies only over https or to loopback, and refuses them from http', () => {
    const { jar } = jarAt();
    expect(jar.setCookie('s=1; Secure', 'http://example.com/')).toBe(false);
    expect(jar.setCookie('s=1; Secure; Domain=example.com', 'https://example.com/')).toBe(true);
    expect(names(jar, 'http://example.com/')).toEqual([]);
    expect(names(jar, 'https://example.com/')).toEqual(['s']);
    // A plain http origin cannot overwrite a Secure cookie.
    expect(jar.setCookie('s=evil; Domain=example.com', 'http://example.com/')).toBe(false);
    expect(jar.setCookie('local=1; Secure', 'http://localhost:3000/')).toBe(true);
    expect(names(jar, 'http://localhost:3000/')).toEqual(['local']);
  });

  it('enforces the __Secure- and __Host- prefixes', () => {
    const { jar } = jarAt();
    expect(jar.setCookie('__Secure-a=1', 'https://h.test/')).toBe(false);
    expect(jar.setCookie('__Secure-a=1; Secure', 'https://h.test/')).toBe(true);
    expect(jar.setCookie('__Host-b=1; Secure', 'https://h.test/x')).toBe(false);
    expect(jar.setCookie('__Host-b=1; Secure; Path=/; Domain=h.test', 'https://h.test/')).toBe(
      false,
    );
    expect(jar.setCookie('__Host-b=1; Secure; Path=/', 'https://h.test/')).toBe(true);
    // RFC 6265bis: the prefixes are matched case-insensitively.
    expect(jar.setCookie('__SECURE-c=1', 'https://h.test/')).toBe(false);
    expect(jar.setCookie('__secure-c=1', 'https://h.test/')).toBe(false);
    expect(jar.setCookie('__host-d=1; Secure', 'https://h.test/x')).toBe(false);
    expect(jar.setCookie('__HOST-d=1; Secure; Path=/; Domain=h.test', 'https://h.test/')).toBe(
      false,
    );
    expect(jar.setCookie('__HoSt-d=1; Secure; Path=/', 'https://h.test/')).toBe(true);
  });

  it('refuses a non-secure cookie from http that would shadow a Secure cookie of the same name', () => {
    const { jar } = jarAt();
    expect(jar.setCookie('s=1; Secure; Path=/app', 'https://example.com/')).toBe(true);
    // Host-only from a subdomain or the parent domain, and a narrower path, all shadow it.
    expect(jar.setCookie('s=evil', 'http://www.example.com/app/x')).toBe(false);
    expect(jar.setCookie('s=evil; Path=/app/admin', 'http://example.com/')).toBe(false);
    expect(jar.setCookie('s=evil; Domain=example.com; Path=/app', 'http://a.example.com/')).toBe(
      false,
    );
    // A path outside the Secure cookie's path, another name or an unrelated domain is fine.
    expect(jar.setCookie('s=ok; Path=/other', 'http://example.com/')).toBe(true);
    expect(jar.setCookie('t=ok; Path=/app', 'http://example.com/')).toBe(true);
    expect(jar.setCookie('s=ok', 'http://example.org/app/x')).toBe(true);
    // A secure origin may still replace it.
    expect(jar.setCookie('s=2; Secure; Path=/app', 'https://example.com/')).toBe(true);
  });

  it('stores SameSite but ignores unknown values', () => {
    const { jar } = jarAt();
    jar.setCookie('a=1; SameSite=lax', 'http://h.test/');
    jar.setCookie('b=1; SameSite=bogus', 'http://h.test/');
    const [a, b] = jar.getCookies('http://h.test/');
    expect(a?.sameSite).toBe('Lax');
    expect(b?.sameSite).toBeUndefined();
  });

  it('never shows values when logged or serialised', () => {
    const { jar } = jarAt();
    jar.setCookie('sid=super-secret-value; HttpOnly', 'http://h.test/');
    const [cookie] = jar.getCookies('http://h.test/');
    expect(JSON.stringify(jar)).not.toContain('super-secret-value');
    expect(JSON.stringify(cookie)).not.toContain('super-secret-value');
    expect(JSON.stringify(cookie)).toContain('"value":"***"');
    expect(inspect(jar)).not.toContain('super-secret-value');
    expect(inspect(cookie)).not.toContain('super-secret-value');
    expect(cookie?.value).toBe('super-secret-value');
  });

  it('clears all cookies or one domain', () => {
    const { jar } = jarAt();
    jar.setCookie('a=1', 'http://a.test/');
    jar.setCookie('b=1', 'http://b.test/');
    jar.clear('a.test');
    expect(jar.all().map((c) => c.name)).toEqual(['b']);
    jar.clear();
    expect(jar.size).toBe(0);
  });
});

describe('cookies in the HTTP client', () => {
  let server: HandlerServer;
  const seen: (string | undefined)[] = [];

  beforeAll(async () => {
    server = await startHandlerServer((req, res) => {
      req.resume();
      seen.push(req.headers.cookie);
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/login') {
        res.writeHead(200, {
          'set-cookie': [
            `sid=${url.searchParams.get('user') ?? 'anon'}-secret; Path=/; HttpOnly`,
            'theme=dark',
          ],
        });
        res.end();
        return;
      }
      if (url.pathname === '/short') {
        res.writeHead(200, {
          'set-cookie': ['sid=7; Path=/; HttpOnly', 'consent=true; Path=/', 'tk=a1b; Path=/'],
        });
        res.end();
        return;
      }
      if (url.pathname === '/login-redirect') {
        res.writeHead(302, { location: '/me', 'set-cookie': 'sid=from-redirect; Path=/' });
        res.end();
        return;
      }
      if (url.pathname === '/logout') {
        res.writeHead(200, { 'set-cookie': 'sid=; Max-Age=0; Path=/' });
        res.end();
        return;
      }
      if (url.pathname === '/slow') {
        return; // never answers
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(req.headers.cookie ?? '');
    });
  });

  afterAll(async () => {
    await server.close();
  });

  it('is off by default', async () => {
    const api = createHttpClient({ baseURL: server.url });
    await api.get('/login');
    expect((await api.get('/me')).text()).toBe('');
    expect(api.cookies).toBeUndefined();
    await api.close();
  });

  it('stores Set-Cookie and sends matching cookies on later requests', async () => {
    const api = createHttpClient({ baseURL: server.url, cookies: true });
    await api.get('/login?user=ada');
    expect((await api.get('/me')).text()).toBe('sid=ada-secret; theme=dark');
    await api.get('/logout');
    expect((await api.get('/me')).text()).toBe('theme=dark');
    await api.close();
  });

  it('stores cookies set on a redirect hop before following it', async () => {
    const api = createHttpClient({ baseURL: server.url, cookies: true });
    const res = await api.get('/login-redirect');
    expect(res.text()).toBe('sid=from-redirect');
    await api.close();
  });

  it('appends jar cookies to a cookie header the request sets', async () => {
    const api = createHttpClient({ baseURL: server.url, cookies: true });
    await api.get('/login?user=bob');
    expect((await api.get('/me', { headers: { cookie: 'own=1' } })).text()).toBe(
      'own=1; sid=bob-secret; theme=dark',
    );
    await api.close();
  });

  it('isolates sessions per client; extend keeps the session unless cookies: true', async () => {
    const root = createHttpClient({ baseURL: server.url, cookies: true });
    const vu1 = root.extend({ cookies: true, tags: { vu: '1' } });
    const vu2 = root.extend({ cookies: true, tags: { vu: '2' } });
    await vu1.get('/login?user=one');
    await vu2.get('/login?user=two');
    expect((await vu1.get('/me')).text()).toContain('sid=one-secret');
    expect((await vu2.get('/me')).text()).toContain('sid=two-secret');
    expect((await root.get('/me')).text()).toBe('');

    const sameSession = vu1.extend({ headers: { 'x-extra': '1' } });
    expect(sameSession.cookies).toBe(vu1.cookies);
    expect((await sameSession.get('/me')).text()).toContain('sid=one-secret');

    const noCookies = vu1.extend({ cookies: false });
    expect((await noCookies.get('/me')).text()).toBe('');
    await root.close();
  });

  it('shares a jar passed to several clients', async () => {
    const jar = new CookieJar();
    const a = createHttpClient({ baseURL: server.url, cookies: jar });
    const b = createHttpClient({ baseURL: server.url, cookies: jar });
    await a.get('/login?user=shared');
    expect((await b.get('/me')).text()).toContain('sid=shared-secret');
    expect(b.cookies).toBe(jar);
    await a.close();
    await b.close();
  });

  it('keeps cookie values out of errors, metrics and serialised responses', async () => {
    const records: RequestMetrics[] = [];
    const api = createHttpClient({
      baseURL: server.url,
      cookies: true,
      onMetrics: (m) => records.push(m),
    });
    const login = await api.get('/login?user=zed');
    const err = await failure(
      api.get('/slow', { timeout: 100, headers: { cookie: 'own=own-secret' } }),
    );
    expect(err).toBeInstanceOf(HttpRequestError);
    const everything = [
      JSON.stringify(login),
      inspect(login),
      JSON.stringify(err.request),
      err.message,
      inspect(err),
      JSON.stringify(records),
      inspect(records, { depth: 5 }),
      JSON.stringify(api.cookies),
      inspect(api.cookies),
    ].join('\n');
    expect(everything).not.toContain('zed-secret');
    expect(everything).not.toContain('own-secret');
    expect(err.request.headers.cookie).toBe('***');
    await api.close();
  });

  it('masks short cookie values in every structural place, not the same words elsewhere (P0-25e)', async () => {
    const api = createHttpClient({ baseURL: server.url, cookies: true });
    const login = await api.get('/short');
    const echo = await api.get('/echo');
    expect(echo.text()).toBe('sid=7; consent=true; tk=a1b');
    expect(echo.request.headers.cookie).toBe('***');
    expect(login.toJSON()['headers']).toMatchObject({ 'set-cookie': '***' });
    const err = await failure(api.get('/slow', { timeout: 100, headers: { cookie: 'own=1' } }));
    expect(err.request.headers.cookie).toBe('***');
    const header = await apiExpect(login)
      .toHaveHeader('set-cookie', 'sid=8; Path=/; HttpOnly')
      .then(
        () => new Error('passed'),
        (e: unknown) => e as Error,
      );
    const session = exportSession(api);
    const shown = [
      JSON.stringify(login),
      inspect(login, { depth: 5 }),
      JSON.stringify(echo.request),
      inspect(echo, { depth: 5 }),
      err.message,
      inspect(err, { depth: 5 }),
      JSON.stringify(err.request),
      header.message,
      inspect(api.cookies),
      inspect(api.cookies?.all()),
      JSON.stringify(session),
      inspect(session),
      inspect(session.cookies),
      inspect(session.cookies[0]),
    ].join('\n');
    for (const pair of ['sid=7', 'consent=true', 'tk=a1b', 'own=1', "'7'", "'true'", "'a1b'"]) {
      expect(shown).not.toContain(pair);
    }
    expect(header.message).toContain('sid=***; Path=/; HttpOnly');
    // The jar registered each name=value pair: text that quotes one is masked in reports...
    expect(maskSecrets('cookie: sid=7; consent=true; tk=a1b')).toBe(
      'cookie: sid=***; consent=***; tk=***',
    );
    // ...while the same short strings elsewhere stay readable.
    expect(maskSecrets('expected true, got 7 (a1b)')).toBe('expected true, got 7 (a1b)');
    // Code still reads the real values.
    expect(session.cookies.map((c) => c.value)).toEqual(['7', 'true', 'a1b']);
    await api.close();
  });

  it('shows a masked cookie header in res.request when the jar sent cookies', async () => {
    const api = createHttpClient({ baseURL: server.url, cookies: true });
    const before = await api.get('/echo');
    expect(before.request.headers.cookie).toBeUndefined();
    await api.get('/login?user=zed');
    const res = await api.get('/echo', { headers: { Cookie: 'own=own-secret' } });
    expect(res.request.headers.cookie).toBe('***');
    expect(res.request.headers.Cookie).toBeUndefined();
    expect(JSON.stringify(res)).not.toContain('secret');
    await api.close();
  });
});
