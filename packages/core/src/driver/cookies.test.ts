import { afterEach, describe, expect, it } from 'vitest';

import {
  checkSessionCookie,
  compileCookieFilter,
  isHostOnlyCookie,
  maskSecrets,
  registerCookieSecrets,
  type SessionCookie,
} from '../index.js';
import { clearSecretsForTest } from '../secrets.js';

const cookie = (over: Partial<SessionCookie>): SessionCookie => ({
  name: 'sid',
  value: 'v',
  domain: 'example.com',
  ...over,
});

describe('isHostOnlyCookie', () => {
  it('follows hostOnly when given, else a leading dot means a domain cookie', () => {
    expect(isHostOnlyCookie({ domain: 'example.com' })).toBe(true);
    expect(isHostOnlyCookie({ domain: '.example.com' })).toBe(false);
    expect(isHostOnlyCookie({ domain: '.example.com', hostOnly: true })).toBe(true);
    expect(isHostOnlyCookie({ domain: 'example.com', hostOnly: false })).toBe(false);
  });

  it('is the rule the URL filter and checkSessionCookie apply to a dotted domain', () => {
    const sub = compileCookieFilter({ urls: ['https://shop.example.com/'] });
    // A dotted domain without hostOnly is a domain cookie, so a subdomain gets it.
    expect(sub?.(cookie({ domain: '.example.com' }))).toBe(true);
    expect(sub?.(cookie({ domain: '.example.com', hostOnly: true }))).toBe(false);
    // ...and so it is refused for a __Host- cookie, like hostOnly: false.
    expect(() =>
      checkSessionCookie(cookie({ name: '__Host-sid', secure: true, domain: '.example.com' }), 0),
    ).toThrow('.hostOnly must be true for a __Host- cookie');
  });
});

describe('registerCookieSecrets', () => {
  afterEach(() => {
    clearSecretsForTest();
  });

  it('registers values of 16 characters or more, and of 8 or more under a secret-looking name', () => {
    registerCookieSecrets([
      cookie({ name: 'sid', value: 'abcd1234', httpOnly: true }),
      cookie({ name: 'session_token', value: 's3ss10n!', httpOnly: false }),
      cookie({ name: 'jwt', value: 'eyJhbGciOi.payload.sig' }),
      cookie({ name: 'tracking', value: 'a1b2c3d4e5f6g7h8i9' }),
      cookie({ name: 'theme', value: 'dark' }),
      null as never,
    ]);
    expect(
      maskSecrets('sid abcd1234 st s3ss10n! jwt eyJhbGciOi.payload.sig t a1b2c3d4e5f6g7h8i9 dark'),
    ).toBe('sid *** st *** jwt *** t *** dark');
  });

  it('masks short values only as name=value pairs, so the bare words stay readable', () => {
    registerCookieSecrets([
      cookie({ name: 'consent', value: 'true', httpOnly: true }),
      cookie({ name: 'ab', value: 'control', httpOnly: true }),
      cookie({ name: 'preferences', value: 'compact-view', httpOnly: true }),
      cookie({ name: 'session', value: 'true', httpOnly: true }),
      cookie({ name: 'auth_mode', value: 'enabled', httpOnly: true }),
      cookie({ name: 'short', value: 'abc', httpOnly: true }),
      cookie({ name: 'sid', value: '7' }),
    ]);
    // P0-25e: every cookie value is masked where it follows its name, whatever its length...
    expect(
      maskSecrets(
        'consent=true ab=control preferences=compact-view session=true auth_mode=enabled short=abc sid=7',
      ),
    ).toBe('consent=*** ab=*** preferences=*** session=*** auth_mode=*** short=*** sid=***');
    // ...but short values are not registered secrets: the same words elsewhere stay readable.
    const text = 'expected true, got control (compact-view, enabled, abc, 7 tries)';
    expect(maskSecrets(text)).toBe(text);
  });

  it('still masks long values anywhere', () => {
    registerCookieSecrets([cookie({ name: 'theme', value: 'a1b2c3d4e5f6g7h8i9' })]);
    expect(maskSecrets('saw a1b2c3d4e5f6g7h8i9 in the page')).toBe('saw *** in the page');
  });
});

describe('compileCookieFilter', () => {
  it('selects every cookie without a filter or with an empty one', () => {
    expect(compileCookieFilter(undefined)).toBeUndefined();
    expect(compileCookieFilter({ timeoutMs: 1_000 })).toBeUndefined();
  });

  it('matches by name and by domain, subdomains included', () => {
    const byName = compileCookieFilter({ name: 'sid' });
    expect(byName?.(cookie({}))).toBe(true);
    expect(byName?.(cookie({ name: 'sid2' }))).toBe(false);
    const byDomain = compileCookieFilter({ domain: '.Example.com' });
    expect(byDomain?.(cookie({ domain: 'shop.example.com' }))).toBe(true);
    expect(byDomain?.(cookie({ domain: 'example.com' }))).toBe(true);
    expect(byDomain?.(cookie({ domain: 'badexample.com' }))).toBe(false);
    // An IP address never matches a longer address by suffix.
    const byIp = compileCookieFilter({ domain: '0.0.1' });
    expect(byIp?.(cookie({ domain: '10.0.0.1' }))).toBe(false);
    expect(compileCookieFilter({ domain: '2.3.4' })?.(cookie({ domain: '1.2.3.4' }))).toBe(false);
    expect(compileCookieFilter({ domain: '10.0.0.1' })?.(cookie({ domain: '10.0.0.1' }))).toBe(
      true,
    );
    // Expiry is not looked at: stores drop expired cookies themselves.
    expect(byName?.(cookie({ expires: 1 }))).toBe(true);
    const both = compileCookieFilter({ name: 'sid', domain: 'example.com' });
    expect(both?.(cookie({ name: 'theme' }))).toBe(false);
  });

  it('matches URLs by the RFC 6265 domain, path and Secure rules', () => {
    const shop = compileCookieFilter({ urls: ['https://shop.example.com/cart/items'] });
    // Host-only cookies need the exact host; domain cookies also cover subdomains.
    expect(shop?.(cookie({ domain: 'shop.example.com' }))).toBe(true);
    expect(shop?.(cookie({ domain: 'example.com' }))).toBe(false);
    expect(shop?.(cookie({ domain: 'example.com', hostOnly: false }))).toBe(true);
    expect(shop?.(cookie({ domain: 'other.com', hostOnly: false }))).toBe(false);
    // Paths: a prefix that ends at a "/" boundary.
    expect(shop?.(cookie({ domain: 'shop.example.com', path: '/cart' }))).toBe(true);
    expect(shop?.(cookie({ domain: 'shop.example.com', path: '/cart/' }))).toBe(true);
    expect(shop?.(cookie({ domain: 'shop.example.com', path: '/car' }))).toBe(false);
    expect(shop?.(cookie({ domain: 'shop.example.com', path: '/admin' }))).toBe(false);
    // Secure cookies go to https and to loopback hosts only.
    const plain = compileCookieFilter({ urls: ['http://shop.example.com/'] });
    expect(plain?.(cookie({ domain: 'shop.example.com', secure: true }))).toBe(false);
    const local = compileCookieFilter({ urls: ['http://localhost:3000/', 'http://[::1]:8080/'] });
    expect(local?.(cookie({ domain: 'localhost', secure: true }))).toBe(true);
    expect(local?.(cookie({ domain: '[::1]' }))).toBe(true);
    // Any URL of the list is enough; IP hosts never match a domain cookie by suffix.
    const ip = compileCookieFilter({ urls: ['http://10.0.0.1/'] });
    expect(ip?.(cookie({ domain: '0.0.1', hostOnly: false }))).toBe(false);
    expect(ip?.(cookie({ domain: '10.0.0.1' }))).toBe(true);
  });

  it('rejects filters that cannot select anything with invalid-request', () => {
    for (const [filter, param] of [
      [{ urls: ['localhost:3000'] }, 'urls'],
      [{ urls: ['file:///tmp/x'] }, 'urls'],
      [{ urls: ['/relative'] }, 'urls'],
      [{ urls: 'http://x.test/' }, 'urls'],
      [{ urls: [] }, 'urls'],
      [{ domain: '' }, 'domain'],
      [{ domain: '.' }, 'domain'],
      [{ name: '' }, 'name'],
    ] as const) {
      expect(() => compileCookieFilter(filter as never)).toThrow(
        expect.objectContaining({ code: 'invalid-request', details: { param } }) as Error,
      );
    }
    expect(() => compileCookieFilter({ urls: ['/login?token=abcdefgh'] })).toThrow(
      'but one is "/login?token=***"',
    );
    expect(() => compileCookieFilter({ urls: [] })).toThrow(
      'Cookie filter urls is empty, so it would select no cookie. Leave urls out',
    );
  });
});

describe('checkSessionCookie', () => {
  const check = (c: unknown): unknown => {
    try {
      checkSessionCookie(c, 3);
      return undefined;
    } catch (err) {
      return err;
    }
  };

  it('never shows a cookie value in its errors, whatever its length (P0-25e)', () => {
    for (const bad of [
      cookie({ name: '__Host-x', value: 'q7', secure: false }),
      cookie({ name: 'sid', value: 'q7', sameSite: 'None' }),
      cookie({ name: 'sid', value: 'q7', domain: 'localhost:3000' }),
      cookie({ name: 'sid', value: 'q7', expires: -1 }),
      { ...cookie({ value: 'q7' }), path: 7 },
    ]) {
      const err = check(bad) as { message: string; details?: unknown };
      expect(err).toBeDefined();
      expect(`${err.message} ${JSON.stringify(err.details)}`).not.toContain('q7');
    }
  });

  it('accepts cookies a browser store keeps', () => {
    for (const c of [
      cookie({}),
      cookie({ domain: '.example.com', path: '/app', expires: 0, httpOnly: true }),
      cookie({ sameSite: 'None', secure: true }),
      cookie({ name: '__Secure-sid', secure: true, hostOnly: false }),
      cookie({ name: '__Host-sid', secure: true, path: '/' }),
      cookie({ name: '__host-sid', secure: true, hostOnly: true }),
      cookie({ domain: '127.0.0.1', hostOnly: true }),
      cookie({ domain: '[::1]' }),
    ]) {
      expect(check(c)).toBeUndefined();
    }
  });

  it('names the field and the cookie, never the value', () => {
    const cases: [unknown, string, string][] = [
      [null, 'cookies[3].name', 'not an object'],
      [cookie({ name: '' }), 'cookies[3].name', 'non-empty string'],
      [cookie({ value: 42 as never }), 'cookies[3] ("sid").value', 'a string'],
      [cookie({ domain: '.' }), '.domain', 'host name'],
      [cookie({ path: 'app' }), '.path', 'start with "/"'],
      [cookie({ expires: Number.NaN }), '.expires', 'epoch milliseconds'],
      [cookie({ expires: Number.POSITIVE_INFINITY }), '.expires', 'not negative'],
      [cookie({ expires: -1 }), '.expires', 'not negative'],
      [cookie({ secure: 'yes' as never }), '.secure', 'true or false'],
      [cookie({ hostOnly: 1 as never }), '.hostOnly', 'true or false'],
      [cookie({ sameSite: 'lax' as never }), '.sameSite', '"Lax"'],
      [cookie({ domain: '127.0.0.1', hostOnly: false }), '.hostOnly', 'IP address'],
      [cookie({ domain: '.10.0.0.1' }), '.hostOnly', 'IP address'],
      [cookie({ domain: '[::1]', hostOnly: false }), '.hostOnly', 'IP address'],
      [cookie({ sameSite: 'None' }), '.secure', 'SameSite "None"'],
      [cookie({ sameSite: 'None', secure: false }), '.secure', 'SameSite "None"'],
      [cookie({ name: '__Secure-sid' }), '("__Secure-sid").secure', '__Secure-'],
      [cookie({ name: '__SECURE-sid' }), '.secure', '__Secure-'],
      [cookie({ name: '__Host-sid' }), '.secure', '__Host-'],
      [cookie({ name: '__Host-sid', secure: true, hostOnly: false }), '.hostOnly', '__Host-'],
      [
        cookie({ name: '__Host-sid', secure: true, domain: '.example.com' }),
        '.hostOnly',
        '__Host-',
      ],
      [cookie({ name: '__Host-sid', secure: true, path: '/app' }), '.path', '"/" for a __Host-'],
      [cookie({ domain: 'localhost:3000' }), '.domain', 'without a port'],
      [cookie({ domain: '.example.com:443' }), '.domain', 'without a port'],
      [cookie({ domain: '[::1]:8080' }), '.domain', 'without a port'],
    ];
    for (const [c, where, problem] of cases) {
      const error = check(
        c !== null && typeof c === 'object' && (c as SessionCookie).value === 'v'
          ? { ...c, value: 'secret-value' }
          : c,
      ) as Error & { details?: { param?: string } };
      expect(error, where).toMatchObject({ code: 'invalid-request' });
      expect(error.message).toContain(where);
      expect(error.message).toContain(problem);
      expect(error.message).not.toContain('secret-value');
      expect(error.details?.param).toMatch(/^cookies\[3\]\./);
    }
  });

  it('explains a port in the domain and names the calling function', () => {
    expect(() => checkSessionCookie(cookie({ domain: 'localhost:3000' }), 0)).toThrow(
      `setCookies() got an invalid cookie: cookies[0] ("sid").domain must be a host name without a port, but got "localhost:3000": cookies are not tied to a port, so use the host alone (for example 'localhost').`,
    );
    expect(() => checkSessionCookie(cookie({ path: 'x' }), 1, 'signInWith')).toThrow(
      /^signInWith\(\) got an invalid cookie: cookies\[1\] \("sid"\)\.path/,
    );
  });
});
