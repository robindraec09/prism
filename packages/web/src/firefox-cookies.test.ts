import { inspect } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  deleteFilter,
  fromBidiCookie,
  restoredBidiCookie,
  sameBidiCookie,
  sameBidiCookieKey,
  storedAsBidi,
  toBidiCookie,
  type BidiCookie,
} from './firefox-cookies.js';

const stored: BidiCookie = {
  name: 'sid',
  value: { type: 'string', value: 'v' },
  domain: '.example.com',
  path: '/',
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  expiry: 1_900_000_000,
};

describe('fromBidiCookie', () => {
  it('maps a domain cookie, expiry in milliseconds and SameSite', () => {
    const cookie = fromBidiCookie(stored);
    expect(cookie).toEqual({
      name: 'sid',
      value: 'v',
      domain: 'example.com',
      hostOnly: false,
      path: '/',
      expires: 1_900_000_000_000,
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    });
    // console.log shows *** (P0-25e); the value is still there for code.
    expect(inspect(cookie)).not.toContain("'v'");
  });

  it('maps a host-only session cookie and leaves out SameSite "default"', () => {
    expect(
      fromBidiCookie({
        ...stored,
        domain: 'localhost',
        sameSite: 'default',
        expiry: undefined,
      }),
    ).toEqual({
      name: 'sid',
      value: 'v',
      domain: 'localhost',
      hostOnly: true,
      path: '/',
      secure: true,
      httpOnly: true,
    });
  });

  it('decodes a base64 value as UTF-8', () => {
    const value = { type: 'base64', value: Buffer.from('caf\u00e9').toString('base64') } as const;
    expect(fromBidiCookie({ ...stored, value }).value).toBe('caf\u00e9');
  });
});

describe('toBidiCookie', () => {
  const now = 1_800_000_000_000;

  it('maps host-only and domain cookies, flags, SameSite and expiry in whole seconds', () => {
    expect(
      toBidiCookie(
        {
          name: 'sid',
          value: 'v',
          domain: 'Example.com',
          hostOnly: false,
          secure: true,
          httpOnly: true,
          sameSite: 'None',
          expires: now + 1_500,
        },
        0,
        now,
      ),
    ).toEqual({
      cookie: {
        name: 'sid',
        value: { type: 'string', value: 'v' },
        domain: '.example.com',
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'none',
        expiry: 1_800_000_002,
      },
      expired: false,
    });
    expect(toBidiCookie({ name: 'a', value: '1', domain: 'example.com' }, 0, now).cookie).toEqual({
      name: 'a',
      value: { type: 'string', value: '1' },
      domain: 'example.com',
      path: '/',
      httpOnly: false,
      secure: false,
    });
    // A leading dot alone means a domain cookie (core's isHostOnlyCookie).
    expect(
      toBidiCookie({ name: 'a', value: '1', domain: '.example.com' }, 0, now).cookie.domain,
    ).toBe('.example.com');
  });

  it('stores a domain cookie for a single-label host such as localhost host-only', () => {
    // Core already refuses hostOnly: false for an IP address.
    for (const domain of ['localhost', '.localhost', 'intranet']) {
      expect(
        toBidiCookie({ name: 'a', value: '1', domain, hostOnly: false }, 0, now).cookie.domain,
      ).toBe(domain.replace(/^\./, ''));
    }
  });

  it('marks a cookie whose expiry has passed, and sends no expiry for it', () => {
    const { cookie, expired } = toBidiCookie(
      { name: 'a', value: '', domain: 'example.com', expires: now },
      0,
      now,
    );
    expect(expired).toBe(true);
    expect(cookie.expiry).toBeUndefined();
  });

  it('refuses what core refuses, naming the field and not the value', () => {
    expect(() =>
      toBidiCookie({ name: '__Host-x', value: 'secret-value', domain: 'example.com' }, 2, now),
    ).toThrow(/cookies\[2\]/);
    try {
      toBidiCookie({ name: 'x', value: 'secret-value', domain: 'localhost:3000' }, 0, now);
    } catch (err) {
      expect((err as Error).message).not.toContain('secret-value');
      expect(err).toMatchObject({ code: 'invalid-request' });
    }
  });
});

describe('comparisons', () => {
  it('matches a stored cookie with what was set, punycode and case aside', () => {
    const set = toBidiCookie({ name: 'sid', value: 'v', domain: 'b\u00fccher.example' }, 0).cookie;
    expect(storedAsBidi({ ...stored, domain: 'xn--bcher-kva.example', path: '/' }, set)).toBe(true);
    expect(storedAsBidi({ ...stored, domain: 'xn--bcher-kva.example', path: '/a' }, set)).toBe(
      false,
    );
    expect(
      storedAsBidi(
        { ...stored, domain: 'xn--bcher-kva.example', value: { type: 'string', value: 'w' } },
        set,
      ),
    ).toBe(false);
  });

  it('tells the same key from the same contents', () => {
    const changed = { ...stored, value: { type: 'string', value: 'w' } } as const;
    expect(sameBidiCookieKey(stored, changed)).toBe(true);
    expect(sameBidiCookie(stored, changed)).toBe(false);
    expect(sameBidiCookie(stored, { ...stored })).toBe(true);
    expect(sameBidiCookieKey(stored, { ...stored, domain: 'example.com' })).toBe(false);
  });

  it('restores a stored cookie exactly and deletes it by name, domain and path', () => {
    expect(restoredBidiCookie(stored)).toEqual({
      name: 'sid',
      value: { type: 'string', value: 'v' },
      domain: '.example.com',
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      expiry: 1_900_000_000,
    });
    expect(
      restoredBidiCookie({ ...stored, sameSite: 'default', expiry: undefined }),
    ).not.toHaveProperty('sameSite');
    expect(deleteFilter(stored)).toEqual({ name: 'sid', domain: '.example.com', path: '/' });
  });
});
