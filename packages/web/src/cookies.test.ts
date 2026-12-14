import { describe, expect, it } from 'vitest';

import { expiredCookie, fromCdpCookie, toCdpCookie, type CdpCookie } from './cookies.js';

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
