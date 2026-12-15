import { inspect } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  expiredCookie,
  fromCdpCookie,
  restoredCookie,
  sameStoredCookie,
  storedAs,
  toCdpCookie,
  type CdpCookie,
} from './cookies.js';

const cdp = (over: Partial<CdpCookie>): CdpCookie => ({
  name: 'sid',
  value: 'v',
  domain: 'shop.test',
  path: '/',
  expires: -1,
  httpOnly: false,
  secure: false,
  session: true,
  ...over,
});

describe('fromCdpCookie', () => {
  it('shows the value as *** in console output only (P0-25e)', () => {
    const cookie = fromCdpCookie(cdp({ value: '7' }));
    expect(inspect(cookie)).toContain("value: '***'");
    expect(inspect(cookie)).not.toContain("'7'");
    expect(cookie.value).toBe('7');
    expect(JSON.parse(JSON.stringify(cookie))).toMatchObject({ value: '7' });
  });

  it('maps host-only and domain cookies, expiry in ms and SameSite', () => {
    expect(fromCdpCookie(cdp({}))).toEqual({
      name: 'sid',
      value: 'v',
      domain: 'shop.test',
      hostOnly: true,
      path: '/',
      secure: false,
      httpOnly: false,
    });
    expect(
      fromCdpCookie(
        cdp({
          domain: '.shop.test',
          expires: 1_800_000_000.5,
          session: false,
          sameSite: 'Lax',
          secure: true,
          httpOnly: true,
        }),
      ),
    ).toEqual({
      name: 'sid',
      value: 'v',
      domain: 'shop.test',
      hostOnly: false,
      path: '/',
      expires: 1_800_000_000_500,
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    });
    // An unknown SameSite value from a newer browser is left out, not passed on.
    expect(fromCdpCookie(cdp({ sameSite: 'Future' }))).not.toHaveProperty('sameSite');
  });
});

describe('toCdpCookie', () => {
  it('sets host-only cookies without a dot and domain cookies with one, expiry in seconds', () => {
    expect(toCdpCookie({ name: 'a', value: '1', domain: 'Shop.Test' }, 0)).toEqual({
      name: 'a',
      value: '1',
      domain: 'shop.test',
      path: '/',
      secure: false,
      httpOnly: false,
    });
    expect(
      toCdpCookie(
        {
          name: 'b',
          value: '2',
          domain: 'shop.test',
          hostOnly: false,
          path: '/app',
          expires: 1_800_000_000_500,
          secure: true,
          httpOnly: true,
          sameSite: 'None',
        },
        1,
      ),
    ).toEqual({
      name: 'b',
      value: '2',
      domain: '.shop.test',
      path: '/app',
      secure: true,
      httpOnly: true,
      sameSite: 'None',
      expires: 1_800_000_000.5,
    });
    // A leading dot alone means a domain cookie; hostOnly wins when both are given.
    expect(toCdpCookie({ name: 'c', value: '', domain: '.shop.test' }, 0).domain).toBe(
      '.shop.test',
    );
    expect(
      toCdpCookie({ name: 'c', value: '', domain: '.shop.test', hostOnly: true }, 0).domain,
    ).toBe('shop.test');
  });

  it('sends a cookie that has already expired with expires: 1 (remove, store nothing)', () => {
    const now = 1_800_000_000_000;
    const at = (expires: number): number | undefined =>
      toCdpCookie({ name: 'a', value: '', domain: 'a.test', expires }, 0, now).expires;
    // 0 would be a session cookie to Chrome; every past time is sent the same way.
    expect(at(0)).toBe(1);
    expect(at(500)).toBe(1);
    expect(at(now)).toBe(1);
    expect(at(now + 1_500)).toBe(1_800_000_001.5);
  });

  it('names the invalid field and the cookie, never its value', () => {
    const cases: [unknown, string, string][] = [
      [null, 'cookies[2].name', 'the cookie is not an object'],
      [{ name: '', value: 'x', domain: 'a.test' }, 'cookies[2].name', 'non-empty string'],
      [{ name: 'sid', value: 42, domain: 'a.test' }, 'cookies[2] ("sid").value', 'a string'],
      [
        { name: 'sid', value: 'secret-value', domain: '.' },
        'cookies[2] ("sid").domain',
        'host name',
      ],
      [{ name: 'sid', value: 'x', domain: 'a.test', path: 'app' }, '.path', 'start with "/"'],
      [{ name: 'sid', value: 'x', domain: 'a.test', expires: Number.NaN }, '.expires', 'epoch'],
      [{ name: 'sid', value: 'x', domain: 'a.test', secure: 'yes' }, '.secure', 'true or false'],
      [{ name: 'sid', value: 'x', domain: 'a.test', hostOnly: 1 }, '.hostOnly', 'true or false'],
      [{ name: 'sid', value: 'x', domain: 'a.test', sameSite: 'lax' }, '.sameSite', '"Lax"'],
      [{ name: 'sid', value: 'x', domain: 'a.test', expires: -1 }, '.expires', 'not negative'],
      // Store rules Chrome applies silently (core's checkSessionCookie).
      [{ name: 'sid', value: 'x', domain: 'a.test', sameSite: 'None' }, '.secure', 'SameSite'],
      [{ name: '__Host-x', value: 'x', domain: '.a.test', secure: true }, '.hostOnly', '__Host-'],
      [{ name: 'sid', value: 'x', domain: '10.0.0.1', hostOnly: false }, '.hostOnly', 'IP'],
    ];
    for (const [cookie, where, problem] of cases) {
      let error: unknown;
      try {
        toCdpCookie(cookie as never, 2);
      } catch (err) {
        error = err;
      }
      expect(error).toMatchObject({ code: 'invalid-request' });
      const message = (error as Error).message;
      expect(message).toContain(where);
      expect(message).toContain(problem);
      expect(message).not.toContain('secret-value');
    }
  });
});

describe('expiredCookie', () => {
  it('keeps the identity of the stored cookie and expires it', () => {
    expect(
      expiredCookie(cdp({ domain: '.shop.test', path: '/a', secure: true, sameSite: 'None' })),
    ).toEqual({
      name: 'sid',
      value: '',
      domain: '.shop.test',
      path: '/a',
      secure: true,
      httpOnly: false,
      sameSite: 'None',
      expires: 1,
    });
  });
});

describe('storedAs', () => {
  const param = toCdpCookie({ name: 'sid', value: 'v', domain: 'shop.test', path: '/a' }, 0);
  it('matches name, path, value and domain', () => {
    expect(storedAs(cdp({ path: '/a' }), param)).toBe(true);
    expect(storedAs(cdp({ path: '/' }), param)).toBe(false);
    expect(storedAs(cdp({ path: '/a', value: 'other' }), param)).toBe(false);
    expect(storedAs(cdp({ path: '/a', domain: '.shop.test' }), param)).toBe(false);
  });
  it('allows for the path and host forms Chrome stores', () => {
    const at = (domain: string, path: string) =>
      toCdpCookie({ name: 'sid', value: 'v', domain, path }, 0);
    expect(storedAs(cdp({ path: '/a%20b/c%3Fd' }), at('shop.test', '/a b/./x/../c?d'))).toBe(true);
    expect(storedAs(cdp({ path: '/a/b' }), at('shop.test', '/a\\b'))).toBe(true);
    expect(storedAs(cdp({ path: '/%C3%A4' }), at('shop.test', '/ä'))).toBe(true);
    expect(storedAs(cdp({ path: '/%zz' }), at('shop.test', '/%zz'))).toBe(true);
    expect(storedAs(cdp({ path: '/b' }), at('shop.test', '/a'))).toBe(false);
    expect(storedAs(cdp({ domain: 'xn--bcher-kva.test' }), at('Bücher.test', '/'))).toBe(true);
    // A host-only parameter is not a stored domain cookie.
    expect(storedAs(cdp({ domain: '.shop.test' }), at('shop.test', '/'))).toBe(false);
  });

  it('accepts a dotted parameter stored host-only (Chrome on localhost)', () => {
    const local = toCdpCookie({ name: 'sid', value: 'v', domain: 'localhost', hostOnly: false }, 0);
    expect(storedAs(cdp({ domain: 'localhost' }), local)).toBe(true);
    expect(storedAs(cdp({ domain: '.localhost' }), local)).toBe(true);
  });
});

describe('restoredCookie', () => {
  it('sets a stored cookie back with its attributes and expiry', () => {
    expect(restoredCookie(cdp({ httpOnly: true }))).toEqual({
      name: 'sid',
      value: 'v',
      domain: 'shop.test',
      path: '/',
      secure: false,
      httpOnly: true,
    });
    expect(
      restoredCookie(
        cdp({ domain: '.shop.test', expires: 1_800_000_000, session: false, sameSite: 'Strict' }),
      ),
    ).toEqual({
      name: 'sid',
      value: 'v',
      domain: '.shop.test',
      path: '/',
      secure: false,
      httpOnly: false,
      sameSite: 'Strict',
      expires: 1_800_000_000,
    });
  });
});

describe('source scheme and port', () => {
  it('restores and expires a cookie bound to the scheme and port it was set from', () => {
    const httpsSet = cdp({ secure: true, sourceScheme: 'Secure', sourcePort: 8443 });
    expect(restoredCookie(httpsSet)).toMatchObject({
      secure: true,
      sourceScheme: 'Secure',
      sourcePort: 8443,
    });
    expect(expiredCookie(httpsSet)).toMatchObject({
      expires: 1,
      sourceScheme: 'Secure',
      sourcePort: 8443,
    });
    // An unspecified port (-1) and an unset scheme are sent back as such.
    expect(restoredCookie(cdp({ sourceScheme: 'Unset', sourcePort: -1 }))).toMatchObject({
      sourceScheme: 'Unset',
      sourcePort: -1,
    });
  });

  it('leaves out source fields Chrome did not report or that CDP would refuse', () => {
    for (const over of [
      {},
      { sourceScheme: 'Bogus', sourcePort: 0 },
      { sourcePort: 70_000 },
      { sourcePort: 1.5 },
    ]) {
      for (const param of [restoredCookie(cdp(over)), expiredCookie(cdp(over))]) {
        expect(param).not.toHaveProperty('sourceScheme');
        expect(param).not.toHaveProperty('sourcePort');
      }
    }
  });
});

describe('sameStoredCookie', () => {
  it('compares every stored field', () => {
    expect(sameStoredCookie(cdp({}), cdp({}))).toBe(true);
    for (const over of [
      { value: 'w' },
      { domain: '.shop.test' },
      { path: '/a' },
      { secure: true },
      { httpOnly: true },
      { sameSite: 'Lax' },
      { expires: 1_800_000_000 },
    ]) {
      expect(sameStoredCookie(cdp({}), cdp(over))).toBe(false);
    }
  });
});
