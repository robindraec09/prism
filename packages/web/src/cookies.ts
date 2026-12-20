/**
 * Mapping between core's `SessionCookie` and CDP's cookie shapes (`Storage.getCookies`,
 * `Storage.setCookies`), for the driver's cookie methods (API-8, P0-25b). Internal.
 */
import { domainToASCII } from 'node:url';

import {
  checkSessionCookie,
  hideCookieValueInInspect,
  isHostOnlyCookie,
  type CookieSameSite,
  type SessionCookie,
} from '@prismtest/core';

/** A cookie as `Storage.getCookies` returns it (the fields the driver reads). */
export interface CdpCookie {
  readonly name: string;
  readonly value: string;
  /** With a leading dot for a domain cookie, without one for a host-only cookie. */
  readonly domain: string;
  readonly path: string;
  /** Epoch seconds; `-1` for a session cookie. */
  readonly expires: number;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly session?: boolean;
  readonly sameSite?: string;
  /** Present on partitioned (CHIPS) cookies. */
  readonly partitionKey?: unknown;
  /**
   * The scheme the cookie was set from (`Secure`, `NonSecure` or `Unset`). Chrome binds
   * cookies to it (scheme-bound cookies), so the driver sends it back when it restores or
   * removes the cookie.
   */
  readonly sourceScheme?: string;
  /** The port the cookie was set from, `-1` when unspecified; sent back like `sourceScheme`. */
  readonly sourcePort?: number;
}

/** A `Network.CookieParam` as `Storage.setCookies` takes it (the fields the driver sends). */
export interface CdpCookieParam {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite?: CookieSameSite;
  /** Epoch seconds. */
  readonly expires?: number;
  /** Only when restoring or removing a stored cookie: the scheme it was set from. */
  readonly sourceScheme?: CdpSourceScheme;
  /** Only when restoring or removing a stored cookie: the port it was set from. */
  readonly sourcePort?: number;
}

/** CDP's `Network.CookieSourceScheme`. */
export type CdpSourceScheme = 'Unset' | 'NonSecure' | 'Secure';

const SOURCE_SCHEMES: ReadonlySet<string> = new Set(['Unset', 'NonSecure', 'Secure']);

/**
 * The `sourceScheme` and `sourcePort` of a stored cookie, as `Storage.setCookies` takes them,
 * so a cookie restored or removed is bound to the same scheme and port as the one the store
 * holds (Chrome's scheme- and port-bound cookies). Unknown or missing values are left out.
 */
function sourceOf(cookie: CdpCookie): Pick<CdpCookieParam, 'sourceScheme' | 'sourcePort'> {
  const { sourceScheme, sourcePort } = cookie;
  return {
    ...(sourceScheme !== undefined && SOURCE_SCHEMES.has(sourceScheme)
      ? { sourceScheme: sourceScheme as CdpSourceScheme }
      : {}),
    ...(typeof sourcePort === 'number' &&
    Number.isInteger(sourcePort) &&
    (sourcePort === -1 || (sourcePort >= 1 && sourcePort <= 65535))
      ? { sourcePort }
      : {}),
  };
}

const SAME_SITE: ReadonlySet<string> = new Set(['Strict', 'Lax', 'None']);

/**
 * A CDP cookie as a `SessionCookie`. Chrome reports a domain cookie's domain with a leading
 * dot; on `localhost` it stores a domain cookie as host-only, so it comes back that way.
 *
 * `console.log` and `util.inspect` of the result show its value as `***` (core's
 * `hideCookieValueInInspect`, P0-25e); code and `JSON.stringify` see the real value.
 *
 * @param cookie - From `Storage.getCookies`.
 * @returns The plain cookie, `expires` in epoch milliseconds.
 *
 * @example
 * ```ts
 * fromCdpCookie({ name: 'sid', value: 'v', domain: '.example.com', path: '/', expires: -1, httpOnly: true, secure: false });
 * // { name: 'sid', value: 'v', domain: 'example.com', hostOnly: false, path: '/', secure: false, httpOnly: true }
 * ```
 */
export function fromCdpCookie(cookie: CdpCookie): SessionCookie {
  const domainCookie = cookie.domain.startsWith('.');
  const expires =
    cookie.session === true || !(cookie.expires >= 0)
      ? undefined
      : Math.round(cookie.expires * 1000);
  // console.log of a cookie getCookies() returned shows its value as *** (P0-25e).
  return hideCookieValueInInspect({
    name: cookie.name,
    value: cookie.value,
    domain: domainCookie ? cookie.domain.slice(1) : cookie.domain,
    hostOnly: !domainCookie,
    path: cookie.path,
    ...(expires === undefined ? {} : { expires }),
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    ...(cookie.sameSite !== undefined && SAME_SITE.has(cookie.sameSite)
      ? { sameSite: cookie.sameSite as CookieSameSite }
      : {}),
  });
}

/**
 * A `SessionCookie` as a CDP cookie parameter, after core's `checkSessionCookie` (field types
 * and the store rules Chrome would apply silently): host-only cookies get their domain without
 * a dot, domain cookies with one (core's `isHostOnlyCookie`: a leading dot on `domain` alone
 * also means a domain cookie);
 * `expires` goes from milliseconds to seconds. A cookie that has already expired (`expires` at
 * or before `now`) gets `expires: 1`, which Chrome reads as "remove the matching cookie, store
 * nothing" (an exact `0` would make it a session cookie). Values never appear in errors.
 *
 * @param cookie - The cookie to set.
 * @param index - Its position, for error messages.
 * @param now - The current time in epoch milliseconds.
 * @returns The CDP parameter.
 * @throws PrismError `invalid-request` naming the field.
 *
 * @example
 * ```ts
 * toCdpCookie({ name: 'sid', value: 'v', domain: 'example.com', hostOnly: false }, 0);
 * // { name: 'sid', value: 'v', domain: '.example.com', path: '/', secure: false, httpOnly: false }
 * ```
 */
export function toCdpCookie(
  cookie: SessionCookie,
  index: number,
  now: number = Date.now(),
): CdpCookieParam {
  checkSessionCookie(cookie, index);
  const { name, value, domain, hostOnly, path, expires, secure, httpOnly, sameSite } = cookie;
  const bare = domain.replace(/^\./, '').toLowerCase();
  const isDomainCookie = !isHostOnlyCookie({
    domain,
    ...(hostOnly === undefined ? {} : { hostOnly }),
  });
  return {
    name,
    value,
    domain: isDomainCookie ? `.${bare}` : bare,
    path: path ?? '/',
    secure: secure ?? false,
    httpOnly: httpOnly ?? false,
    ...(sameSite === undefined ? {} : { sameSite }),
    ...(expires === undefined ? {} : { expires: expires <= now ? 1 : expires / 1000 }),
  };
}

/** A host as Chrome stores it: lower case, non-ASCII labels in punycode. */
function canonicalHost(host: string): string {
  const lower = host.toLowerCase();
  if (/^[\x21-\x7e]*$/.test(lower)) return lower;
  const ascii = domainToASCII(lower);
  return ascii === '' ? lower : ascii;
}

/**
 * A cookie path compared loosely, because Chrome canonicalises paths as URL paths (dot
 * segments resolved, `\\` as `/`, spaces, `#`, `?`, quotes and non-ASCII percent-encoded):
 * both sides get dot segments resolved and percent-escapes decoded.
 */
function loosePath(path: string): string {
  const out: string[] = [];
  for (const segment of path.replace(/\\/g, '/').split('/').slice(1)) {
    if (segment === '..') out.pop();
    else if (segment !== '.') out.push(segment);
  }
  const joined = `/${out.join('/')}`;
  return joined.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/**
 * Whether a stored cookie is the one a parameter set: same name and value, the same host
 * (Chrome stores a domain cookie for `localhost` or a public suffix as host-only, so a dotted
 * parameter also matches the host-only cookie of the same host; non-ASCII hosts as punycode),
 * and the same path once both are canonicalised loosely (Chrome percent-encodes and resolves
 * paths).
 *
 * @param stored - From `Storage.getCookies`.
 * @param param - What `Storage.setCookies` was given.
 * @returns `true` when the store holds the cookie as set.
 *
 * @example
 * ```ts
 * storedAs(
 *   { name: 'sid', value: 'v', domain: 'localhost', path: '/a%20b', expires: -1, httpOnly: false, secure: false },
 *   { name: 'sid', value: 'v', domain: '.localhost', path: '/a b', secure: false, httpOnly: false },
 * ); // true
 * ```
 */
export function storedAs(stored: CdpCookie, param: CdpCookieParam): boolean {
  if (stored.name !== param.name || stored.value !== param.value) return false;
  const want = param.domain.startsWith('.') ? param.domain.slice(1) : param.domain;
  const dotted = stored.domain.startsWith('.');
  const have = dotted ? stored.domain.slice(1) : stored.domain;
  if (canonicalHost(have) !== canonicalHost(want)) return false;
  if (dotted && !param.domain.startsWith('.')) return false;
  return stored.path === param.path || loosePath(stored.path) === loosePath(param.path);
}

/**
 * Whether two cookies read from the store are the same cookie with the same contents
 * (name, domain, path, value, flags, expiry).
 *
 * @param a - From `Storage.getCookies`.
 * @param b - From `Storage.getCookies`.
 * @returns `true` when nothing differs.
 *
 * @example
 * ```ts
 * const c = { name: 'sid', value: 'v', domain: 'localhost', path: '/', expires: -1, httpOnly: false, secure: false };
 * sameStoredCookie(c, { ...c, value: 'w' }); // false
 * ```
 */
export function sameStoredCookie(a: CdpCookie, b: CdpCookie): boolean {
  return (
    a.name === b.name &&
    a.domain === b.domain &&
    a.path === b.path &&
    a.value === b.value &&
    a.secure === b.secure &&
    a.httpOnly === b.httpOnly &&
    a.sameSite === b.sameSite &&
    a.expires === b.expires
  );
}

/**
 * The CDP parameter that puts a stored cookie back as it was (its expiry kept), to undo a
 * replacement when a `setCookies` batch is rolled back.
 *
 * `sourceScheme` and `sourcePort` are sent back as `Storage.getCookies` reported them, so a
 * cookie set over https stays bound to the secure scheme and its port (Chrome binds cookies to
 * both). CDP's `priority` is not sent back, so the restored cookie gets the default `Medium`
 * priority: it only orders evictions once a domain holds more than 180 cookies.
 *
 * @param cookie - From `Storage.getCookies`, before the batch.
 * @returns The parameter for `Storage.setCookies`.
 *
 * @example
 * ```ts
 * restoredCookie({ name: 'sid', value: 'v', domain: 'localhost', path: '/', expires: -1, httpOnly: true, secure: false });
 * // { name: 'sid', value: 'v', domain: 'localhost', path: '/', secure: false, httpOnly: true }
 * ```
 */
export function restoredCookie(cookie: CdpCookie): CdpCookieParam {
  const session = cookie.session === true || !(cookie.expires >= 0);
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    ...(cookie.sameSite !== undefined && SAME_SITE.has(cookie.sameSite)
      ? { sameSite: cookie.sameSite as CookieSameSite }
      : {}),
    ...(session ? {} : { expires: cookie.expires }),
    ...sourceOf(cookie),
  };
}

/**
 * The CDP parameter that removes a stored cookie: the same name, domain (dot included), path,
 * flags, `sourceScheme` and `sourcePort`, with an expiry in the past, which makes Chrome delete
 * the cookie it replaces (a cookie written from a non-secure scheme could not replace one
 * bound to the secure scheme).
 *
 * @param cookie - From `Storage.getCookies`.
 * @returns The parameter for `Storage.setCookies`.
 *
 * @example
 * ```ts
 * expiredCookie({ name: 'sid', value: 'v', domain: '.example.com', path: '/', expires: -1, httpOnly: true, secure: false });
 * // { name: 'sid', value: '', domain: '.example.com', path: '/', secure: false, httpOnly: true, expires: 1 }
 * ```
 */
export function expiredCookie(cookie: CdpCookie): CdpCookieParam {
  return {
    name: cookie.name,
    value: '',
    domain: cookie.domain,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    ...(cookie.sameSite !== undefined && SAME_SITE.has(cookie.sameSite)
      ? { sameSite: cookie.sameSite as CookieSameSite }
      : {}),
    expires: 1,
    ...sourceOf(cookie),
  };
}
