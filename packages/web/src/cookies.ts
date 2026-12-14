/**
 * Mapping between core's `SessionCookie` and CDP's cookie shapes (`Storage.getCookies`,
 * `Storage.setCookies`), for the driver's cookie methods (API-8, P0-25b). Internal.
 */
import { PrismError, type CookieSameSite, type SessionCookie } from '@prismtest/core';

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
}

const SAME_SITE: ReadonlySet<string> = new Set(['Strict', 'Lax', 'None']);

/**
 * A CDP cookie as a `SessionCookie`. Chrome reports a domain cookie's domain with a leading
 * dot; on `localhost` it stores a domain cookie as host-only, so it comes back that way.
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
  return {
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
  };
}

function invalidCookie(index: number, field: string, name: unknown, problem: string): PrismError {
  const which =
    typeof name === 'string' && name !== ''
      ? `cookies[${index}] (${JSON.stringify(name.slice(0, 100))})`
      : `cookies[${index}]`;
  return new PrismError({
    code: 'invalid-request',
    message: `setCookies() got an invalid cookie: ${which}.${field} ${problem}. For example: { name: 'sid', value: token, domain: 'localhost', path: '/' }.`,
    retryable: false,
    details: { param: `cookies[${index}].${field}` },
  });
}

/**
 * A `SessionCookie` as a CDP cookie parameter, after checking its fields: host-only cookies get
 * their domain without a dot, domain cookies with one (a leading dot on `domain` alone also
 * means a domain cookie); `expires` goes from milliseconds to seconds. Values never appear in
 * errors.
 *
 * @param cookie - The cookie to set.
 * @param index - Its position, for error messages.
 * @returns The CDP parameter.
 * @throws PrismError `invalid-request` naming the field.
 *
 * @example
 * ```ts
 * toCdpCookie({ name: 'sid', value: 'v', domain: 'example.com', hostOnly: false }, 0);
 * // { name: 'sid', value: 'v', domain: '.example.com', path: '/', secure: false, httpOnly: false }
 * ```
 */
export function toCdpCookie(cookie: SessionCookie, index: number): CdpCookieParam {
  if (typeof cookie !== 'object' || cookie === null) {
    throw invalidCookie(index, 'name', undefined, 'is missing: the cookie is not an object');
  }
  const { name, value, domain, hostOnly, path, expires, secure, httpOnly, sameSite } = cookie;
  if (typeof name !== 'string' || name === '') {
    throw invalidCookie(index, 'name', name, 'must be a non-empty string');
  }
  if (typeof value !== 'string') throw invalidCookie(index, 'value', name, 'must be a string');
  if (typeof domain !== 'string' || domain.replace(/^\./, '') === '') {
    throw invalidCookie(index, 'domain', name, 'must be a non-empty host name');
  }
  if (hostOnly !== undefined && typeof hostOnly !== 'boolean') {
    throw invalidCookie(index, 'hostOnly', name, 'must be true or false');
  }
  if (path !== undefined && (typeof path !== 'string' || !path.startsWith('/'))) {
    throw invalidCookie(index, 'path', name, 'must start with "/"');
  }
  if (expires !== undefined && (typeof expires !== 'number' || !Number.isFinite(expires))) {
    throw invalidCookie(index, 'expires', name, 'must be a time in epoch milliseconds');
  }
  for (const [field, flag] of [
    ['secure', secure],
    ['httpOnly', httpOnly],
  ] as const) {
    if (flag !== undefined && typeof flag !== 'boolean') {
      throw invalidCookie(index, field, name, 'must be true or false');
    }
  }
  if (sameSite !== undefined && !SAME_SITE.has(sameSite)) {
    throw invalidCookie(index, 'sameSite', name, 'must be "Strict", "Lax" or "None"');
  }
  const bare = domain.replace(/^\./, '').toLowerCase();
  const isDomainCookie = hostOnly === undefined ? domain.startsWith('.') : !hostOnly;
  return {
    name,
    value,
    domain: isDomainCookie ? `.${bare}` : bare,
    path: path ?? '/',
    secure: secure ?? false,
    httpOnly: httpOnly ?? false,
    ...(sameSite === undefined ? {} : { sameSite }),
    ...(expires === undefined ? {} : { expires: expires / 1000 }),
  };
}

/**
 * The CDP parameter that removes a stored cookie: the same name, domain (dot included), path
 * and flags, with an expiry in the past, which makes Chrome delete the cookie it replaces.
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
  };
}
