import type { CallOptions } from './actions.js';
import { maskUrl } from '../mask-url.js';
import { PrismError } from './errors.js';

const COOKIE_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:', 'ws:', 'wss:']);

/**
 * The `SameSite` attribute of a cookie, as browsers and CDP spell it.
 *
 * @example
 * ```ts
 * import type { CookieSameSite } from '@prismtest/core';
 *
 * const sameSite: CookieSameSite = 'Lax';
 * ```
 */
export type CookieSameSite = 'Strict' | 'Lax' | 'None';

/**
 * A cookie as plain data, in the shape browsers and drivers use, so an auth
 * session can move between the `api` client and a UI session (API-8):
 * `DriverSession.getCookies()` returns these, `setCookies()` takes them, and
 * `@prismtest/api`'s `ApiSession` holds them.
 *
 * Mapping for drivers: a host-only cookie is set for exactly `domain` (CDP
 * `domain` without a leading dot, WebDriver BiDi `storage.setCookie` likewise);
 * a domain cookie for `domain` and its subdomains (CDP and BiDi
 * `domain: '.' + domain`). `expires` is epoch **milliseconds** (CDP and BiDi
 * use seconds). An IPv6 host keeps its brackets (`[::1]`), as `URL.hostname`
 * does.
 *
 * @example
 * ```ts
 * import type { SessionCookie } from '@prismtest/core';
 *
 * const sid: SessionCookie = { name: 'sid', value: 'abc', domain: 'localhost', path: '/', httpOnly: true };
 * ```
 */
export interface SessionCookie {
  readonly name: string;
  readonly value: string;
  /** Domain without a leading dot, for example `shop.example.com`. */
  readonly domain: string;
  /** `true`: only for exactly `domain`. `false`: also its subdomains. Default `true`. */
  readonly hostOnly?: boolean;
  /** Default `/`. */
  readonly path?: string;
  /** Expiry in epoch milliseconds; absent for a session cookie. */
  readonly expires?: number;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
  readonly sameSite?: CookieSameSite;
}

/**
 * Which cookies `DriverSession.getCookies()` returns and `clearCookies()`
 * removes. Every given field must match; no field means every cookie.
 *
 * @example
 * ```ts
 * import type { CookieFilter } from '@prismtest/core';
 *
 * const sentToTheApi: CookieFilter = { urls: ['http://localhost:3000/api/'] };
 * const oneDomain: CookieFilter = { domain: 'example.com', name: 'sid' };
 * ```
 */
export interface CookieFilter extends CallOptions {
  /**
   * Only cookies the browser would send to at least one of these absolute
   * `http`, `https`, `ws` or `wss` URLs: domain, path and `Secure` rules of RFC 6265 (a `Secure` cookie goes
   * to `https:`/`wss:` and to loopback hosts, as browsers allow). `SameSite`
   * is not applied: it depends on the page that makes the request.
   */
  readonly urls?: readonly string[];
  /** Only cookies set for this domain or one of its subdomains (`example.com` also matches `shop.example.com`). */
  readonly domain?: string;
  /** Only cookies with this exact name. */
  readonly name?: string;
}

function isLoopback(host: string): boolean {
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '[::1]' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/** A host as `URL.hostname` gives it: IPv6 in brackets, IPv4 normalised to dotted decimal. */
function isIpHost(host: string): boolean {
  return host.startsWith('[') || /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** RFC 6265 5.1.4. */
function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
}

function invalidFilter(message: string, param: string): PrismError {
  return new PrismError({
    code: 'invalid-request',
    message,
    retryable: false,
    details: { param },
  });
}

/** A cookie filter checked and parsed by {@link compileCookieFilter}. */
export type CookieMatcher = (cookie: SessionCookie) => boolean;

/**
 * Checks a {@link CookieFilter} and turns it into a predicate, so every
 * driver filters cookies by the same rules. Drivers call it before they
 * talk to the browser, so a bad filter fails with `invalid-request` and
 * nothing is read or removed.
 *
 * @param filter - The filter given to `getCookies()` or `clearCookies()`.
 * @returns A predicate over cookies; `undefined` when the filter selects every cookie.
 * @throws PrismError `invalid-request` for a URL that is not an absolute http(s) or ws(s) URL, or an empty domain or name.
 *
 * @example
 * ```ts
 * import { compileCookieFilter } from '@prismtest/core';
 *
 * const matches = compileCookieFilter({ urls: ['https://shop.example.com/cart'] });
 * matches?.({ name: 'sid', value: 'x', domain: 'example.com', hostOnly: false }); // true
 * ```
 */
export function compileCookieFilter(filter: CookieFilter | undefined): CookieMatcher | undefined {
  if (filter === undefined) return undefined;
  const tests: CookieMatcher[] = [];
  const { name, domain, urls } = filter;
  if (name !== undefined) {
    if (typeof name !== 'string' || name === '') {
      throw invalidFilter(
        `Cookie filter name must be a non-empty string, but got ${JSON.stringify(name)}. For example: { name: 'sid' }.`,
        'name',
      );
    }
    tests.push((c) => c.name === name);
  }
  if (domain !== undefined) {
    if (typeof domain !== 'string' || domain.replace(/^\./, '') === '') {
      throw invalidFilter(
        `Cookie filter domain must be a non-empty string, but got ${JSON.stringify(domain)}. For example: { domain: 'example.com' }.`,
        'domain',
      );
    }
    const d = domain.replace(/^\./, '').toLowerCase();
    tests.push((c) => {
      const own = c.domain.replace(/^\./, '').toLowerCase();
      return own === d || own.endsWith(`.${d}`);
    });
  }
  if (urls !== undefined) {
    if (!Array.isArray(urls)) {
      throw invalidFilter(
        `Cookie filter urls must be an array of absolute URLs. For example: { urls: ['http://localhost:3000/'] }.`,
        'urls',
      );
    }
    const parsed = (urls as readonly unknown[]).map((u) => {
      const url = typeof u === 'string' && URL.canParse(u) ? new URL(u) : undefined;
      // `localhost:3000` parses as a URL with the scheme `localhost:`, so the scheme is checked.
      if (url === undefined || !COOKIE_SCHEMES.has(url.protocol)) {
        throw invalidFilter(
          `Cookie filter urls must be absolute http, https, ws or wss URLs, but one is ${typeof u === 'string' ? JSON.stringify(maskUrl(u.slice(0, 200))) : typeof u}. For example: { urls: ['http://localhost:3000/'] }.`,
          'urls',
        );
      }
      const host = url.hostname.toLowerCase();
      return {
        host,
        path: url.pathname.startsWith('/') ? url.pathname : '/',
        secure: url.protocol === 'https:' || url.protocol === 'wss:' || isLoopback(host),
      };
    });
    tests.push((c) => {
      const domainOf = c.domain.replace(/^\./, '').toLowerCase();
      return parsed.some(
        (u) =>
          (c.hostOnly === false
            ? u.host === domainOf || (!isIpHost(u.host) && u.host.endsWith(`.${domainOf}`))
            : u.host === domainOf) &&
          pathMatches(u.path, c.path ?? '/') &&
          (c.secure !== true || u.secure),
      );
    });
  }
  if (tests.length === 0) return undefined;
  return (c) => tests.every((t) => t(c));
}
