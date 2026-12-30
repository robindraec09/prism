/**
 * Mapping between core's `SessionCookie` and WebDriver BiDi's cookie shapes (`storage.*`), for
 * the Firefox driver's cookie methods (API-8, WEB-2, P1-21). Internal.
 */
import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';

import {
  checkSessionCookie,
  hideCookieValueInInspect,
  isHostOnlyCookie,
  type CookieSameSite,
  type SessionCookie,
} from '@prismtest/core';

/** BiDi `network.BytesValue`. */
export type BidiBytesValue =
  | { readonly type: 'string'; readonly value: string }
  | { readonly type: 'base64'; readonly value: string };

/** BiDi `network.SameSite`; Firefox also answers `default` for a cookie set without one. */
export type BidiSameSite = 'strict' | 'lax' | 'none' | 'default';

/** A cookie as `storage.getCookies` returns it (`network.Cookie`, the fields the driver reads). */
export interface BidiCookie {
  readonly name: string;
  readonly value: BidiBytesValue;
  /** With a leading dot for a domain cookie, without one for a host-only cookie. */
  readonly domain: string;
  readonly path: string;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite?: string;
  /** Epoch seconds; absent for a session cookie. */
  readonly expiry?: number;
}

/** A `storage.PartialCookie` as `storage.setCookie` takes it (the fields the driver sends). */
export interface BidiPartialCookie {
  readonly name: string;
  readonly value: BidiBytesValue;
  readonly domain: string;
  readonly path: string;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite?: BidiSameSite;
  /** Epoch seconds. */
  readonly expiry?: number;
}

const FROM_BIDI_SAME_SITE: Readonly<Record<string, CookieSameSite>> = {
  strict: 'Strict',
  lax: 'Lax',
  none: 'None',
};

const TO_BIDI_SAME_SITE: Readonly<Record<CookieSameSite, BidiSameSite>> = {
  Strict: 'strict',
  Lax: 'lax',
  None: 'none',
};

/**
 * The text of a BiDi bytes value: a string as it is, base64 decoded as UTF-8 (Firefox sends
 * base64 only for values that are not valid UTF-8 text, which no `SessionCookie` can hold
 * exactly).
 */
function bytesText(value: BidiBytesValue): string {
  return value.type === 'base64'
    ? Buffer.from(value.value, 'base64').toString('utf8')
    : value.value;
}

/**
 * A BiDi cookie as a `SessionCookie`. Firefox reports a domain cookie's domain with a leading
 * dot; `sameSite: 'default'` (set without one) is left out, like an unknown value.
 *
 * `console.log` and `util.inspect` of the result show its value as `***` (core's
 * `hideCookieValueInInspect`, P0-25e); code and `JSON.stringify` see the real value.
 *
 * @param cookie - From `storage.getCookies`.
 * @returns The plain cookie, `expires` in epoch milliseconds.
 *
 * @example
 * ```ts
 * fromBidiCookie({ name: 'sid', value: { type: 'string', value: 'v' }, domain: '.example.com', path: '/', httpOnly: true, secure: false, sameSite: 'lax' });
 * // { name: 'sid', value: 'v', domain: 'example.com', hostOnly: false, path: '/', secure: false, httpOnly: true, sameSite: 'Lax' }
 * ```
 */
export function fromBidiCookie(cookie: BidiCookie): SessionCookie {
  const domainCookie = cookie.domain.startsWith('.');
  const sameSite = cookie.sameSite === undefined ? undefined : FROM_BIDI_SAME_SITE[cookie.sameSite];
  return hideCookieValueInInspect({
    name: cookie.name,
    value: bytesText(cookie.value),
    domain: domainCookie ? cookie.domain.slice(1) : cookie.domain,
    hostOnly: !domainCookie,
    path: cookie.path,
    ...(typeof cookie.expiry === 'number' && cookie.expiry >= 0
      ? { expires: cookie.expiry * 1000 }
      : {}),
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    ...(sameSite === undefined ? {} : { sameSite }),
  });
}

/**
 * Whether Firefox can hold a domain cookie for this host: not for an IP address or a single
 * label such as `localhost` (it refuses `.localhost` with `NS_ERROR_ILLEGAL_VALUE`). Chrome
 * stores such a domain cookie as host-only, so the driver does the same.
 */
function domainCookieAllowed(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '');
  return isIP(bare) === 0 && host.includes('.');
}

/**
 * A `SessionCookie` as a BiDi partial cookie, after core's `checkSessionCookie` (field types
 * and the store rules a browser would apply silently): host-only cookies get their domain
 * without a dot, domain cookies with one (core's `isHostOnlyCookie`), except on an IP address
 * or a single-label host such as `localhost`, where the cookie is host-only (as Chrome stores
 * it); `expires` goes from milliseconds to whole seconds, rounded up.
 *
 * @param cookie - The cookie to set.
 * @param index - Its position, for error messages.
 * @returns The BiDi cookie, and whether it has already expired (`expires` at or before `now`):
 *   such a cookie removes the stored cookie it matches and is not set.
 * @throws PrismError `invalid-request` naming the field.
 *
 * @example
 * ```ts
 * toBidiCookie({ name: 'sid', value: 'v', domain: 'example.com', hostOnly: false }, 0);
 * // { cookie: { name: 'sid', value: { type: 'string', value: 'v' }, domain: '.example.com', path: '/', httpOnly: false, secure: false }, expired: false }
 * ```
 */
export function toBidiCookie(
  cookie: SessionCookie,
  index: number,
  now: number = Date.now(),
): { readonly cookie: BidiPartialCookie; readonly expired: boolean } {
  checkSessionCookie(cookie, index);
  const { name, value, domain, hostOnly, path, expires, secure, httpOnly, sameSite } = cookie;
  const bare = domain.replace(/^\./, '').toLowerCase();
  const isDomainCookie =
    !isHostOnlyCookie({ domain, ...(hostOnly === undefined ? {} : { hostOnly }) }) &&
    domainCookieAllowed(bare);
  return {
    cookie: {
      name,
      value: { type: 'string', value },
      domain: isDomainCookie ? `.${bare}` : bare,
      path: path ?? '/',
      httpOnly: httpOnly ?? false,
      secure: secure ?? false,
      ...(sameSite === undefined ? {} : { sameSite: TO_BIDI_SAME_SITE[sameSite] }),
      ...(expires === undefined || expires <= now ? {} : { expiry: Math.ceil(expires / 1000) }),
    },
    expired: expires !== undefined && expires <= now,
  };
}

/** A host as Firefox stores it: lower case, non-ASCII labels in punycode. */
function canonicalHost(host: string): string {
  const lower = host.toLowerCase();
  if (/^[\x21-\x7e]*$/.test(lower)) return lower;
  const ascii = domainToASCII(lower);
  return ascii === '' ? lower : ascii;
}

/**
 * Whether a stored cookie is the one a partial cookie set: same name and value, the same
 * domain (dot included; non-ASCII hosts as punycode) and the same path.
 *
 * @param stored - From `storage.getCookies`.
 * @param partial - What `storage.setCookie` was given.
 * @returns `true` when the store holds the cookie as set.
 *
 * @example
 * ```ts
 * storedAsBidi(
 *   { name: 'sid', value: { type: 'string', value: 'v' }, domain: 'localhost', path: '/', httpOnly: false, secure: false },
 *   { name: 'sid', value: { type: 'string', value: 'v' }, domain: 'localhost', path: '/', httpOnly: false, secure: false },
 * ); // true
 * ```
 */
export function storedAsBidi(stored: BidiCookie, partial: BidiPartialCookie): boolean {
  return (
    stored.name === partial.name &&
    bytesText(stored.value) === bytesText(partial.value) &&
    canonicalHost(stored.domain) === canonicalHost(partial.domain) &&
    stored.path === partial.path
  );
}

/**
 * Whether two stored cookies are the same cookie (name, domain, path), whatever their contents.
 *
 * @example
 * ```ts
 * const c = { name: 'sid', value: { type: 'string', value: 'v' }, domain: 'localhost', path: '/', httpOnly: false, secure: false } as const;
 * sameBidiCookieKey(c, { ...c, value: { type: 'string', value: 'w' } }); // true
 * ```
 */
export function sameBidiCookieKey(
  a: Pick<BidiCookie, 'name' | 'domain' | 'path'>,
  b: Pick<BidiCookie, 'name' | 'domain' | 'path'>,
): boolean {
  return (
    a.name === b.name && canonicalHost(a.domain) === canonicalHost(b.domain) && a.path === b.path
  );
}

/**
 * Whether two stored cookies are the same cookie with the same contents (value, flags,
 * SameSite, expiry).
 *
 * @example
 * ```ts
 * const c = { name: 'sid', value: { type: 'string', value: 'v' }, domain: 'localhost', path: '/', httpOnly: false, secure: false } as const;
 * sameBidiCookie(c, { ...c, value: { type: 'string', value: 'w' } }); // false
 * ```
 */
export function sameBidiCookie(a: BidiCookie, b: BidiCookie): boolean {
  return (
    sameBidiCookieKey(a, b) &&
    a.value.type === b.value.type &&
    a.value.value === b.value.value &&
    a.httpOnly === b.httpOnly &&
    a.secure === b.secure &&
    a.sameSite === b.sameSite &&
    a.expiry === b.expiry
  );
}

/**
 * The partial cookie that puts a stored cookie back as it was (value bytes, flags, SameSite and
 * expiry kept), to undo a replacement when a `setCookies` batch is rolled back.
 *
 * @param cookie - From `storage.getCookies`, before the batch.
 * @returns The parameter for `storage.setCookie`.
 *
 * @example
 * ```ts
 * restoredBidiCookie({ name: 'sid', value: { type: 'string', value: 'v' }, domain: 'localhost', path: '/', httpOnly: true, secure: false, sameSite: 'default' });
 * // { name: 'sid', value: { type: 'string', value: 'v' }, domain: 'localhost', path: '/', httpOnly: true, secure: false }
 * ```
 */
export function restoredBidiCookie(cookie: BidiCookie): BidiPartialCookie {
  const sameSite = cookie.sameSite;
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    ...(sameSite === 'strict' || sameSite === 'lax' || sameSite === 'none' ? { sameSite } : {}),
    ...(typeof cookie.expiry === 'number' ? { expiry: cookie.expiry } : {}),
  };
}

/**
 * The `storage.deleteCookies` filter that selects exactly one stored cookie: its name, domain
 * (dot included) and path.
 *
 * @example
 * ```ts
 * deleteFilter({ name: 'sid', domain: '.example.com', path: '/' });
 * // { name: 'sid', domain: '.example.com', path: '/' }
 * ```
 */
export function deleteFilter(cookie: Pick<BidiCookie, 'name' | 'domain' | 'path'>): {
  readonly name: string;
  readonly domain: string;
  readonly path: string;
} {
  return { name: cookie.name, domain: cookie.domain, path: cookie.path };
}
