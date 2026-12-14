import { describe, expect, it } from 'vitest';

import { compileCookieFilter, type SessionCookie } from '../index.js';

const cookie = (over: Partial<SessionCookie>): SessionCookie => ({
  name: 'sid',
  value: 'v',
  domain: 'example.com',
  ...over,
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
  });
});
