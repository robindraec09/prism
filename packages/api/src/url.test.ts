import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHttpClient, type HttpClient } from './index.js';
import { startTestServer, type Echo, type TestServer } from './test-utils/server.js';
import { appendQuery, baseUrlParts, encodeParams, resolveAgainst, resolveUrl } from './url.js';

describe('resolveAgainst (base split once per client)', () => {
  it('gives the same URL as resolveUrl for every kind of base and input', () => {
    const bases = [
      'http://h',
      'http://h/',
      'http://h/api',
      'http://h/api/v1///',
      'http://h/api?api-version=1&x=%20',
      'https://u:p@h:8443/a/b/?q=1#frag',
      'http://[::1]:3000/x',
    ];
    const inputs = [
      '/users',
      'users',
      '//users/1?page=2',
      '',
      'files:batchDelete',
      'http://other.test/abs?y=1',
      new URL('https://other.test/u?z=2#f'),
      '/q?b=2&c=%2F',
    ];
    for (const b of bases) {
      const base = new URL(b);
      const parts = baseUrlParts(base);
      for (const input of inputs) {
        expect(resolveAgainst(input, parts).href).toBe(resolveUrl(input, base).href);
      }
    }
    // The joining rules themselves (the split must not change them).
    const api = baseUrlParts(new URL('http://h/api/v1/?k=1'));
    expect(resolveAgainst('//users?page=2', api).href).toBe('http://h/api/v1/users?k=1&page=2');
    expect(resolveAgainst('files:batchDelete', api).href).toBe(
      'http://h/api/v1/files:batchDelete?k=1',
    );
    expect(() => resolveAgainst('/x', undefined)).toThrow(TypeError);
    expect(() => resolveAgainst('ftp://h/x', baseUrlParts(new URL('http://h')))).toThrow(
      /Unsupported URL protocol/,
    );
  });
});

describe('appendQuery', () => {
  // Regression (P0-24): `url.searchParams.append` re-serialised the existing query, so
  // `%20` became `+`, `~` became `%7E` and `?flag` became `?flag=`, breaking signed URLs.
  it('keeps an existing query byte for byte and encodes only the new parameters', () => {
    const url = new URL('http://h/p?path=a%2Fb&plus=x+y&space=a%20b&u=caf%C3%A9&flag&t=~&e=');
    const before = url.search;
    appendQuery(url, { q: 'a/b c+d', u: 'ü' });
    expect(url.search).toBe(`${before}&q=a%2Fb+c%2Bd&u=%C3%BC`);
  });

  it('keeps raw unicode and spaces that the URL parser encoded once', () => {
    const url = new URL('http://h/p?name=José Ü&x=1');
    const before = url.search;
    expect(before).toBe('?name=Jos%C3%A9%20%C3%9C&x=1');
    appendQuery(url, { y: '2' });
    expect(url.search).toBe(`${before}&y=2`);
  });

  it('starts a query when there is none, and changes nothing for an empty one', () => {
    const url = new URL('http://h/p');
    appendQuery(url, { a: 1 });
    expect(url.href).toBe('http://h/p?a=1');
    const same = new URL('http://h/p?x=%20');
    appendQuery(same, { skipped: undefined });
    expect(same.href).toBe('http://h/p?x=%20');
  });

  it('keeps the fragment', () => {
    const url = new URL('http://h/p?a=%2F#frag');
    appendQuery(url, { b: 1 });
    expect(url.href).toBe('http://h/p?a=%2F&b=1#frag');
  });

  it('encodes parameters as application/x-www-form-urlencoded', () => {
    expect(encodeParams({ a: 'x y', b: ['1', '2'], c: null, d: true })).toBe(
      'a=x+y&b=1&b=2&d=true',
    );
    expect(encodeParams(new URLSearchParams([['k', 'v/w']]))).toBe('k=v%2Fw');
  });
});

describe('query option against a server', () => {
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

  it('sends the path query unchanged and appends the query option', async () => {
    const echo = await api
      .get('/echo?sig=a%2Fb%2B%3D&q=x+y&s=a%20b&u=%E2%9C%93&flag', {
        query: { page: 2, term: 'a b/ü' },
      })
      .json<Echo>();
    expect(echo.url).toBe(
      '/echo?sig=a%2Fb%2B%3D&q=x+y&s=a%20b&u=%E2%9C%93&flag&page=2&term=a+b%2F%C3%BC',
    );
  });

  it('keeps the base URL query and the path query raw', async () => {
    const client = api.extend({ baseURL: `${server.url}/api?v=a%20b` });
    const echo = await client.get('/x?k=%2F', { query: { n: '+' } }).json<Echo>();
    expect(echo.url).toBe('/api/x?v=a%20b&k=%2F&n=%2B');
  });
});
