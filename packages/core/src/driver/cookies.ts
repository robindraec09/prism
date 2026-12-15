import type { CallOptions } from './actions.js';
import { isSecretParamName, maskUrl } from '../mask-url.js';
import { registerCookiePair, registerSecret } from '../secrets.js';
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
 * Host-only or domain cookie ({@link isHostOnlyCookie}): `hostOnly` decides
 * when it is given. Without it, a leading dot on `domain` (`'.example.com'`,
 * as a `Set-Cookie` `Domain=` attribute or a CDP cookie spells it) means a
 * domain cookie, and no dot means a host-only cookie. Drivers, cookie
 * filters and the api client's `importSession()` all follow this rule.
 *
 * Mapping for drivers: a host-only cookie is set for exactly `domain` (CDP
 * `domain` without a leading dot, WebDriver BiDi `storage.setCookie` likewise);
 * a domain cookie for `domain` and its subdomains (CDP and BiDi
 * `domain: '.' + domain`). `domain` is a host name or IP address with no port
 * (cookies are not tied to a port). `expires` is epoch **milliseconds** (CDP and BiDi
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
  /**
   * Host name, for example `shop.example.com`, without a port. Cookies that
   * drivers and the api client return never have a leading dot; one given
   * here with a leading dot (`.example.com`) is a domain cookie unless
   * `hostOnly: true` says otherwise.
   */
  readonly domain: string;
  /**
   * `true`: only for exactly `domain`. `false`: also its subdomains. Default:
   * `false` when `domain` starts with a dot, else `true` (see
   * {@link isHostOnlyCookie}).
   */
  readonly hostOnly?: boolean;
  /** Default `/`. */
  readonly path?: string;
  /**
   * Expiry in epoch milliseconds (`>= 0`); absent for a session cookie. A
   * time in the past makes `setCookies()` remove a stored cookie with the
   * same name, domain and path and store nothing, as a browser does for an
   * expired `Set-Cookie`.
   */
  readonly expires?: number;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
  readonly sameSite?: CookieSameSite;
}

/**
 * Whether a cookie is host-only (sent to exactly its `domain`) rather than a
 * domain cookie (also sent to subdomains): `hostOnly` when given, else
 * `true` unless `domain` has a leading dot. The one rule every driver, the
 * cookie filter and `@prismtest/api` use, so a cookie means the same in a
 * browser and in the api client.
 *
 * @param cookie - The cookie (only `domain` and `hostOnly` are read).
 * @returns `true` for a host-only cookie.
 *
 * @example
 * ```ts
 * import { isHostOnlyCookie } from '@prismtest/core';
 *
 * isHostOnlyCookie({ domain: 'example.com' }); // true
 * isHostOnlyCookie({ domain: '.example.com' }); // false: a domain cookie
 * isHostOnlyCookie({ domain: '.example.com', hostOnly: true }); // true
 * ```
 */
export function isHostOnlyCookie(cookie: Pick<SessionCookie, 'domain' | 'hostOnly'>): boolean {
  return cookie.hostOnly ?? !cookie.domain.startsWith('.');
}

/**
 * Shortest cookie value {@link registerCookieSecrets} registers as a secret
 * (masked anywhere) whatever the cookie's name: 16 characters. Session IDs, JWTs and CSRF tokens are longer;
 * shorter values (`true`, `dark`, `en-US`, `control`) are preferences, consent
 * flags and A/B buckets whose masking would hide unrelated words in every
 * report.
 */
const MIN_COOKIE_SECRET_LENGTH = 16;

/**
 * Shortest value of a cookie with a secret-looking name (the rule URL query
 * parameters and environment variables are masked by: `sid`, `session`,
 * `token`, `auth`, …) that {@link registerCookieSecrets} registers as a
 * secret: 8 characters, so "true" and "enabled" of `session=true` or
 * `auth=enabled` stay readable outside the pair (which is masked).
 */
const MIN_NAMED_COOKIE_SECRET_LENGTH = 8;

/**
 * Registers cookies for masking, so no cookie value appears in errors, logs
 * or reports (P0-25e). Drivers call it on the cookies `getCookies()` returns
 * and `setCookies()` takes, and `app.signInWith()` calls it, so
 * `@prismtest/api`'s `applySession`/`readSession` reach it too.
 *
 * Two rules, by length:
 *
 * - A value that is plausibly a secret is registered with `registerSecret`
 *   and masked as a substring everywhere: a value of at least 16 characters
 *   (a session ID, JWT or CSRF token), or of at least 8 characters under a
 *   name that looks secret by the rule `maskUrl` and environment masking use
 *   (the name contains `token`, `sess`, `auth`, `key`, `secret`, `jwt`, …,
 *   or has the word `sid`).
 * - Every other value, whatever its length (`sid=7`, `consent=true`), is
 *   registered as a cookie pair (`registerCookiePair`): it is masked where
 *   it follows its name (`consent=***`), but the bare word elsewhere in a
 *   report stays readable, because masking `true` or `en` everywhere would
 *   make reports unreadable.
 *
 * Wherever cookies are structured data, every value is masked regardless:
 * `Cookie`/`Set-Cookie` header values and cookie objects in errors
 * (`expected`, `actual`, `details`, and the quoted values in the error's
 * message), `@prismtest/api` request and response serialisation, and
 * `console.log` of the cookies drivers and `ApiSession` return (see
 * `docs/design/driver-interface.md` §4). Behaviour change in P0-25e: short
 * values used to stay readable in `name=value` text.
 *
 * @param cookies - Cookies as plain data; anything that is not one is skipped.
 *
 * @example
 * ```ts
 * import { maskSecrets, registerCookieSecrets } from '@prismtest/core';
 *
 * registerCookieSecrets([
 *   { name: 'sid', value: 's3ss10n-id', domain: 'localhost', httpOnly: true },
 *   { name: 'consent', value: 'true', domain: 'localhost', httpOnly: true },
 * ]);
 * maskSecrets('sid s3ss10n-id; consent=true; flag true'); // 'sid ***; consent=***; flag true'
 * ```
 */
export function registerCookieSecrets(cookies: readonly SessionCookie[]): void {
  for (const c of cookies) {
    if (typeof c !== 'object' || c === null || typeof c.value !== 'string') continue;
    if (
      c.value.length >= MIN_COOKIE_SECRET_LENGTH ||
      (c.value.length >= MIN_NAMED_COOKIE_SECRET_LENGTH &&
        typeof c.name === 'string' &&
        isSecretParamName(c.name))
    ) {
      registerSecret(c.value);
    } else if (typeof c.name === 'string') {
      registerCookiePair(c.name, c.value);
    }
  }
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
  /**
   * Only cookies set for this domain or one of its subdomains (`example.com`
   * also matches `shop.example.com`). An IP address matches only cookies set
   * for exactly that address.
   */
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

/**
 * A cookie filter checked and parsed by {@link compileCookieFilter}: `true`
 * for a cookie the filter selects.
 *
 * @example
 * ```ts
 * import { compileCookieFilter, type CookieMatcher } from '@prismtest/core';
 *
 * const isSid: CookieMatcher = compileCookieFilter({ name: 'sid' }) ?? (() => true);
 * isSid({ name: 'sid', value: 'x', domain: 'localhost' }); // true
 * ```
 */
export type CookieMatcher = (cookie: SessionCookie) => boolean;

/**
 * Checks a {@link CookieFilter} and turns it into a predicate, so every
 * driver filters cookies by the same rules. Drivers call it before they
 * talk to the browser, so a bad filter fails with `invalid-request` and
 * nothing is read or removed.
 *
 * The predicate does not look at `expires`: it filters what a cookie store
 * still holds, and stores drop expired cookies themselves. (The api client's
 * `CookieJar.getCookies()` leaves expired cookies out for the same reason.)
 *
 * @param filter - The filter given to `getCookies()` or `clearCookies()`.
 * @returns A predicate over cookies; `undefined` when the filter selects every cookie.
 * @throws PrismError `invalid-request` for a URL that is not an absolute http(s) or ws(s) URL, an empty `urls` list, or an empty domain or name.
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
      return own === d || (!isIpHost(own) && own.endsWith(`.${d}`));
    });
  }
  if (urls !== undefined) {
    if (!Array.isArray(urls) || urls.length === 0) {
      throw invalidFilter(
        Array.isArray(urls)
          ? `Cookie filter urls is empty, so it would select no cookie. Leave urls out to select every cookie, or list at least one URL. For example: { urls: ['http://localhost:3000/'] }.`
          : `Cookie filter urls must be an array of absolute URLs. For example: { urls: ['http://localhost:3000/'] }.`,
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
          (isHostOnlyCookie(c)
            ? u.host === domainOf
            : u.host === domainOf || (!isIpHost(u.host) && u.host.endsWith(`.${domainOf}`))) &&
          pathMatches(u.path, c.path ?? '/') &&
          (c.secure !== true || u.secure),
      );
    });
  }
  if (tests.length === 0) return undefined;
  return (c) => tests.every((t) => t(c));
}

/**
 * The public call a cookie was given to, named in {@link checkSessionCookie}'s
 * errors.
 *
 * @example
 * ```ts
 * import type { CookieCaller } from '@prismtest/core';
 *
 * const caller: CookieCaller = 'signInWith';
 * ```
 */
export type CookieCaller = 'setCookies' | 'signInWith';

function invalidCookie(
  caller: CookieCaller,
  index: number,
  field: string,
  name: unknown,
  problem: string,
): PrismError {
  const which =
    typeof name === 'string' && name !== ''
      ? `cookies[${index}] (${JSON.stringify(name.slice(0, 100))})`
      : `cookies[${index}]`;
  // An api session holds every cookie the client received, so the bad one may have nothing to do with signing in.
  const hint =
    caller === 'signInWith'
      ? ` This cookie may be unrelated to signing in (a session holds every cookie the api client received): pass only the cookies the app needs, for example app.signInWith(api.session.cookies.filter((c) => c.name === 'sid')), or fix the cookie.`
      : ` For example: { name: 'sid', value: token, domain: 'localhost', path: '/' }.`;
  return new PrismError({
    code: 'invalid-request',
    message: `${caller}() got an invalid cookie: ${which}.${field} ${problem}.${hint}`,
    retryable: false,
    details: { param: `cookies[${index}].${field}` },
  });
}

const SAME_SITE: ReadonlySet<string> = new Set(['Strict', 'Lax', 'None']);

/**
 * Checks a cookie before a driver sets it, so every driver accepts and
 * refuses the same cookies: the field types, and the rules a browser's
 * cookie store applies silently (it drops such a cookie without an error).
 *
 * - `name` non-empty, `value` a string, `domain` a host name or IP address
 *   without a port (a leading dot means a domain cookie unless `hostOnly`
 *   says otherwise, see {@link isHostOnlyCookie});
 * - `path` starts with `/`; `expires` is a finite, non-negative epoch time in
 *   milliseconds;
 * - `hostOnly: false` needs a host name, not an IP address;
 * - `sameSite: 'None'` needs `secure: true`;
 * - a `__Secure-` name needs `secure: true`; a `__Host-` name needs
 *   `secure: true`, a host-only cookie and path `/` (prefixes in any case).
 *
 * Messages name the cookie and the field, never the value.
 *
 * @param cookie - The cookie to check (any value, as it comes from a test).
 * @param index - Its position in the list, for the message and `details.param`.
 * @param caller - The public call that got the cookie, named in the message (default `setCookies`).
 * @throws PrismError `invalid-request` naming the field, for example `cookies[1] ("sid").secure`.
 *
 * @example
 * ```ts
 * import { checkSessionCookie } from '@prismtest/core';
 *
 * checkSessionCookie({ name: 'sid', value: 'v', domain: 'localhost', sameSite: 'Lax' }, 0); // ok
 * checkSessionCookie({ name: 'sid', value: 'v', domain: 'localhost', sameSite: 'None' }, 0); // throws: secure must be true
 * ```
 */
export function checkSessionCookie(
  cookie: unknown,
  index: number,
  caller: CookieCaller = 'setCookies',
): asserts cookie is SessionCookie {
  if (typeof cookie !== 'object' || cookie === null) {
    throw invalidCookie(
      caller,
      index,
      'name',
      undefined,
      'is missing: the cookie is not an object',
    );
  }
  const { name, value, domain, hostOnly, path, expires, secure, httpOnly, sameSite } =
    cookie as Record<string, unknown>;
  if (typeof name !== 'string' || name === '') {
    throw invalidCookie(caller, index, 'name', name, 'must be a non-empty string');
  }
  if (typeof value !== 'string')
    throw invalidCookie(caller, index, 'value', name, 'must be a string');
  if (typeof domain !== 'string' || domain.replace(/^\./, '') === '') {
    throw invalidCookie(caller, index, 'domain', name, 'must be a non-empty host name');
  }
  // One colon outside brackets (`localhost:3000`), or one after them (`[::1]:3000`): a port.
  if (/^[^:[\]]*:[^:]*$/.test(domain) || /\]:/.test(domain)) {
    throw invalidCookie(
      caller,
      index,
      'domain',
      name,
      `must be a host name without a port, but got ${JSON.stringify(domain.slice(0, 200))}: cookies are not tied to a port, so use the host alone (for example 'localhost')`,
    );
  }
  if (hostOnly !== undefined && typeof hostOnly !== 'boolean') {
    throw invalidCookie(caller, index, 'hostOnly', name, 'must be true or false');
  }
  if (path !== undefined && (typeof path !== 'string' || !path.startsWith('/'))) {
    throw invalidCookie(caller, index, 'path', name, 'must start with "/"');
  }
  if (
    expires !== undefined &&
    (typeof expires !== 'number' || !Number.isFinite(expires) || expires < 0)
  ) {
    throw invalidCookie(
      caller,
      index,
      'expires',
      name,
      'must be a time in epoch milliseconds (finite and not negative; leave it out for a session cookie)',
    );
  }
  for (const [field, flag] of [
    ['secure', secure],
    ['httpOnly', httpOnly],
  ] as const) {
    if (flag !== undefined && typeof flag !== 'boolean') {
      throw invalidCookie(caller, index, field, name, 'must be true or false');
    }
  }
  if (sameSite !== undefined && (typeof sameSite !== 'string' || !SAME_SITE.has(sameSite))) {
    throw invalidCookie(caller, index, 'sameSite', name, 'must be "Strict", "Lax" or "None"');
  }
  const bare = domain.replace(/^\./, '');
  const isHostOnly = isHostOnlyCookie({ domain, hostOnly });
  if (!isHostOnly && (isIpHost(bare) || bare.includes(':'))) {
    throw invalidCookie(
      caller,
      index,
      'hostOnly',
      name,
      'must be true for an IP address domain: only host names have subdomains',
    );
  }
  if (sameSite === 'None' && secure !== true) {
    throw invalidCookie(
      caller,
      index,
      'secure',
      name,
      'must be true for a SameSite "None" cookie (browsers drop it otherwise)',
    );
  }
  const lower = name.toLowerCase();
  if (lower.startsWith('__secure-') && secure !== true) {
    throw invalidCookie(caller, index, 'secure', name, 'must be true for a __Secure- cookie');
  }
  if (lower.startsWith('__host-')) {
    if (secure !== true) {
      throw invalidCookie(caller, index, 'secure', name, 'must be true for a __Host- cookie');
    }
    if (!isHostOnly) {
      throw invalidCookie(
        caller,
        index,
        'hostOnly',
        name,
        'must be true for a __Host- cookie (a domain without a leading dot)',
      );
    }
    if (path !== undefined && path !== '/') {
      throw invalidCookie(caller, index, 'path', name, 'must be "/" for a __Host- cookie');
    }
  }
}
