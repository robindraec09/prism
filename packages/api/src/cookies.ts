import { isIP } from 'node:net';
import { inspect } from 'node:util';

import { registerCookiePair, type CookieSameSite } from '@prismtest/core';

import { MASK } from './mask.js';

/**
 * The `SameSite` attribute of a cookie; defined in `@prismtest/core` and
 * re-exported here. Prism stores it so cookies can be handed to a browser
 * (API-8) unchanged; the HTTP client itself does not enforce it, because API
 * requests have no "site" that initiated them.
 *
 * @example
 * ```ts
 * import type { CookieSameSite } from '@prismtest/api';
 *
 * const sameSite: CookieSameSite = 'Lax';
 * ```
 */
export type { CookieSameSite };

/**
 * A cookie stored in a {@link CookieJar}. `JSON.stringify` and `console.log`
 * show `value` as `***`; read `cookie.value` in test code to see it.
 *
 * @example
 * ```ts
 * const [sid] = jar.getCookies('http://localhost:3000/');
 * sid.name;     // 'sid'
 * sid.httpOnly; // true
 * ```
 */
export interface Cookie {
  readonly name: string;
  /** The raw value. Never logged: serialised forms show `***`. */
  readonly value: string;
  /** Domain without a leading dot, lower-case. */
  readonly domain: string;
  /** `true` when the cookie had no `Domain` attribute: sent only to that exact host. */
  readonly hostOnly: boolean;
  readonly path: string;
  /** Expiry in epoch milliseconds, or `undefined` for a session cookie. */
  readonly expires: number | undefined;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly sameSite: CookieSameSite | undefined;
}

/**
 * Options for {@link CookieJar}.
 *
 * @example
 * ```ts
 * let now = Date.parse('2030-01-01T00:00:00Z');
 * const jar = new CookieJar({ now: () => now });
 * ```
 */
export interface CookieJarOptions {
  /** Clock in epoch milliseconds, for expiry. Default `Date.now`. Tests pass a fake one. */
  now?: () => number;
}

class StoredCookie implements Cookie {
  constructor(
    readonly name: string,
    readonly value: string,
    readonly domain: string,
    readonly hostOnly: boolean,
    readonly path: string,
    readonly expires: number | undefined,
    readonly secure: boolean,
    readonly httpOnly: boolean,
    readonly sameSite: CookieSameSite | undefined,
    readonly created: number,
  ) {}

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      value: MASK,
      domain: this.domain,
      hostOnly: this.hostOnly,
      path: this.path,
      expires: this.expires === undefined ? undefined : new Date(this.expires).toISOString(),
      secure: this.secure,
      httpOnly: this.httpOnly,
      sameSite: this.sameSite,
    };
  }

  [inspect.custom](depth: number, options: object, inspectFn: typeof inspect): string {
    return `Cookie ${inspectFn(this.toJSON(), { ...options, depth })}`;
  }
}

// RFC 6265bis: a cookie whose name and value together exceed 4096 bytes is ignored, and
// so is an attribute value longer than 1024 bytes.
const MAX_NAME_VALUE = 4096;
const MAX_ATTRIBUTE = 1024;
// Limits that keep a misbehaving server from growing a jar without bound.
const MAX_COOKIES_PER_DOMAIN = 180;
const MAX_COOKIES = 3000;
// Control characters other than tab make a cookie invalid (RFC 6265bis 5.7).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/;

function isLoopback(host: string): boolean {
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '[::1]' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/** Secure cookies may be set and sent over https, and to loopback hosts as browsers allow. */
function isSecureOrigin(url: URL): boolean {
  return url.protocol === 'https:' || isLoopback(url.hostname);
}

function bareHost(url: URL): string {
  // URL.hostname keeps the brackets of an IPv6 address.
  return url.hostname.toLowerCase();
}

function isIpHost(host: string): boolean {
  return host.startsWith('[') || isIP(host) !== 0;
}

/** RFC 6265 5.1.3. */
function domainMatches(host: string, domain: string): boolean {
  return host === domain || (!isIpHost(host) && host.endsWith(`.${domain}`));
}

/** RFC 6265 5.1.4: the directory of the request path. */
function defaultPath(url: URL): string {
  const path = url.pathname;
  if (!path.startsWith('/')) return '/';
  const last = path.lastIndexOf('/');
  return last <= 0 ? '/' : path.slice(0, last);
}

/** RFC 6265 5.1.4. */
function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath.charAt(cookiePath.length) === '/';
}

function parseSameSite(value: string): CookieSameSite | undefined {
  switch (value.toLowerCase()) {
    case 'strict':
      return 'Strict';
    case 'lax':
      return 'Lax';
    case 'none':
      return 'None';
    default:
      return undefined;
  }
}

/**
 * A cookie store for one HTTP session, following RFC 6265 (`Domain`, `Path`,
 * `Expires`, `Max-Age`, `Secure`, `HttpOnly`, `SameSite`, `__Secure-` and
 * `__Host-` prefixes). Give a client one with `createHttpClient({ cookies:
 * true })`, or share one jar between clients by passing it as `cookies`.
 *
 * Differences from a browser: there is no public-suffix list, so a server can
 * set a cookie for a parent domain such as `Domain=co.uk` (single-label
 * domains like `Domain=com` are refused); `SameSite` is stored but not
 * enforced. Values are never logged: `JSON.stringify` and `console.log` of
 * the jar or its cookies show `***`, and each stored cookie's `name=value`
 * is masked in reports whatever its length (core's `registerCookiePair`;
 * at most 10,000 pairs per process).
 *
 * @example
 * ```ts
 * import { CookieJar, createHttpClient } from '@prismtest/api';
 *
 * const jar = new CookieJar();
 * const api = createHttpClient({ baseURL: 'http://localhost:3000', cookies: jar });
 * await api.post('/login', { form: { user: 'ada', password: 'pw' } });
 * jar.getCookies('http://localhost:3000/').map((c) => c.name); // ['sid']
 * await api.get('/me'); // sends `cookie: sid=...`
 * ```
 */
export class CookieJar {
  // domain -> cookies for that domain
  readonly #store = new Map<string, StoredCookie[]>();
  readonly #now: () => number;
  #count = 0;
  #created = 0;

  constructor(options: CookieJarOptions = {}) {
    this.#now = options.now ?? Date.now;
  }

  #shadowsSecure(name: string, domain: string, path: string): boolean {
    for (const [storedDomain, list] of this.#store) {
      if (!domainMatches(storedDomain, domain) && !domainMatches(domain, storedDomain)) continue;
      for (const c of list) {
        if (c.secure && c.name === name && pathMatches(path, c.path)) return true;
      }
    }
    return false;
  }

  /**
   * Stores the cookie of one `Set-Cookie` header value received from `url`.
   * Invalid cookies are ignored, as browsers do, and nothing is logged.
   *
   * @returns `true` if the cookie was stored or removed (expired), `false` if ignored.
   *
   * @example
   * ```ts
   * jar.setCookie('theme=dark; Path=/; Max-Age=3600', 'http://localhost:3000/');
   * ```
   */
  setCookie(header: string, url: string | URL): boolean {
    const target = typeof url === 'string' ? new URL(url) : url;
    const now = this.#now();
    const semicolon = header.indexOf(';');
    const pair = semicolon < 0 ? header : header.slice(0, semicolon);
    const eq = pair.indexOf('=');
    if (eq < 0) return false;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (name === '' || name.length + value.length > MAX_NAME_VALUE) return false;
    if (CONTROL.test(name) || CONTROL.test(value)) return false;

    const host = bareHost(target);
    let domain: string | undefined;
    let path: string | undefined;
    let expires: number | undefined;
    let maxAge: number | undefined;
    let secure = false;
    let httpOnly = false;
    let sameSite: CookieSameSite | undefined;

    const attributes = semicolon < 0 ? [] : header.slice(semicolon + 1).split(';');
    for (const attribute of attributes) {
      const sep = attribute.indexOf('=');
      const key = (sep < 0 ? attribute : attribute.slice(0, sep)).trim().toLowerCase();
      const raw = sep < 0 ? '' : attribute.slice(sep + 1).trim();
      if (raw.length > MAX_ATTRIBUTE) continue;
      switch (key) {
        case 'expires': {
          const time = Date.parse(raw);
          if (!Number.isNaN(time)) expires = time;
          break;
        }
        case 'max-age':
          if (/^-?\d+$/.test(raw)) {
            const seconds = Number(raw);
            maxAge = seconds <= 0 ? -Infinity : now + seconds * 1000;
          }
          break;
        case 'domain':
          if (raw !== '') domain = raw.replace(/^\./, '').toLowerCase();
          break;
        case 'path':
          path = raw.startsWith('/') ? raw : undefined;
          break;
        case 'secure':
          secure = true;
          break;
        case 'httponly':
          httpOnly = true;
          break;
        case 'samesite':
          sameSite = parseSameSite(raw);
          break;
        default:
          break;
      }
    }

    let hostOnly = true;
    if (domain !== undefined) {
      if (!domainMatches(host, domain)) return false;
      // Without a public-suffix list, refuse at least single-label parents (`com`, `local`).
      if (domain !== host && !domain.includes('.')) return false;
      // A Domain attribute, even one equal to the host, also covers subdomains; IP
      // addresses have none.
      hostOnly = isIpHost(host);
    }
    const cookieDomain = hostOnly ? host : (domain as string);
    if (secure && !isSecureOrigin(target)) return false;
    // RFC 6265bis 5.7: the prefixes are matched case-insensitively.
    const lowerName = name.toLowerCase();
    if (lowerName.startsWith('__secure-') && !secure) return false;
    if (lowerName.startsWith('__host-') && (!secure || domain !== undefined || path !== '/')) {
      return false;
    }

    const expiry = maxAge ?? expires;
    const cookiePath = path ?? defaultPath(target);
    // RFC 6265bis 5.7: a non-secure origin cannot set a cookie that would overwrite or
    // shadow a Secure cookie of the same name whose domain matches (either way) and whose
    // path the new path is under.
    if (!isSecureOrigin(target) && this.#shadowsSecure(name, cookieDomain, cookiePath)) {
      return false;
    }
    const list = this.#store.get(cookieDomain) ?? [];
    // RFC 6265bis 5.7: same name, domain, host-only flag and path replace a cookie.
    const index = list.findIndex(
      (c) => c.name === name && c.path === cookiePath && c.hostOnly === hostOnly,
    );
    const previous = index < 0 ? undefined : list[index];
    if (expiry !== undefined && expiry <= now) {
      if (previous !== undefined) {
        list.splice(index, 1);
        this.#count--;
        if (list.length === 0) this.#store.delete(cookieDomain);
        return true;
      }
      return false;
    }
    // Its `name=value` is masked in reports from now on, whatever the value's length (P0-25e);
    // the bare value is not registered as a secret, so `theme=dark` does not hide "dark".
    registerCookiePair(name, value);
    const cookie = new StoredCookie(
      name,
      value,
      cookieDomain,
      hostOnly,
      cookiePath,
      expiry,
      secure,
      httpOnly,
      sameSite,
      previous?.created ?? this.#created++,
    );
    if (previous !== undefined) {
      list[index] = cookie;
      return true;
    }
    if (list.length >= MAX_COOKIES_PER_DOMAIN || this.#count >= MAX_COOKIES) {
      this.#evictExpired(now);
      if (list.length >= MAX_COOKIES_PER_DOMAIN || this.#count >= MAX_COOKIES) return false;
    }
    list.push(cookie);
    this.#store.set(cookieDomain, list);
    this.#count++;
    return true;
  }

  /**
   * Returns the cookies that a request to `url` would send, longest path
   * first, then oldest first (RFC 6265 5.4). Expired cookies are dropped.
   *
   * @example
   * ```ts
   * jar.getCookies('http://localhost:3000/account').map((c) => `${c.name}=${c.value}`);
   * ```
   */
  getCookies(url: string | URL): Cookie[] {
    const target = typeof url === 'string' ? new URL(url) : url;
    const host = bareHost(target);
    const now = this.#now();
    const secureOk = isSecureOrigin(target);
    const path = target.pathname === '' ? '/' : target.pathname;
    const out: StoredCookie[] = [];
    // Candidate domains: the host and each parent (a.b.example.com, b.example.com, ...).
    let domain = host;
    for (;;) {
      const list = this.#store.get(domain);
      if (list !== undefined) {
        for (let i = list.length - 1; i >= 0; i--) {
          const cookie = list[i] as StoredCookie;
          if (cookie.expires !== undefined && cookie.expires <= now) {
            list.splice(i, 1);
            this.#count--;
            continue;
          }
          if (cookie.hostOnly && cookie.domain !== host) continue;
          if (cookie.secure && !secureOk) continue;
          if (!pathMatches(path, cookie.path)) continue;
          out.push(cookie);
        }
        if (list.length === 0) this.#store.delete(domain);
      }
      if (isIpHost(host)) break;
      const dot = domain.indexOf('.');
      if (dot < 0) break;
      domain = domain.slice(dot + 1);
    }
    out.sort((a, b) => b.path.length - a.path.length || a.created - b.created);
    return out;
  }

  /**
   * Returns the `cookie` request header for `url`, or `undefined` when no
   * cookie matches.
   *
   * @example
   * ```ts
   * jar.getCookieHeader('http://localhost:3000/'); // 'sid=abc; theme=dark'
   * ```
   */
  getCookieHeader(url: string | URL): string | undefined {
    if (this.#count === 0) return undefined;
    const cookies = this.getCookies(url);
    if (cookies.length === 0) return undefined;
    let header = '';
    for (const cookie of cookies) {
      header +=
        header === '' ? `${cookie.name}=${cookie.value}` : `; ${cookie.name}=${cookie.value}`;
    }
    return header;
  }

  /**
   * Returns every stored, unexpired cookie (for example to hand a session to
   * a browser).
   *
   * @example
   * ```ts
   * jar.all().length; // 2
   * ```
   */
  all(): Cookie[] {
    this.#evictExpired(this.#now());
    return [...this.#store.values()].flat();
  }

  /**
   * Removes every cookie, or those of one domain.
   *
   * @example
   * ```ts
   * jar.clear();
   * ```
   */
  clear(domain?: string): void {
    if (domain === undefined) {
      this.#store.clear();
      this.#count = 0;
      return;
    }
    const key = domain.replace(/^\./, '').toLowerCase();
    this.#count -= this.#store.get(key)?.length ?? 0;
    this.#store.delete(key);
  }

  /** Number of stored cookies, expired ones included until they are next looked at. */
  get size(): number {
    return this.#count;
  }

  #evictExpired(now: number): void {
    for (const [domain, list] of this.#store) {
      const kept = list.filter((c) => c.expires === undefined || c.expires > now);
      this.#count -= list.length - kept.length;
      if (kept.length === 0) this.#store.delete(domain);
      else this.#store.set(domain, kept);
    }
  }

  /** Masked form for logs: values are `***`. */
  toJSON(): unknown {
    return { cookies: this.all() };
  }

  /** @internal Masks values in `console.log`. */
  [inspect.custom](depth: number, options: object, inspectFn: typeof inspect): string {
    return `CookieJar ${inspectFn(this.all(), { ...options, depth })}`;
  }
}
