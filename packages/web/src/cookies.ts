/**
 * Mapping between core's `SessionCookie` and CDP's cookie shapes (`Storage.getCookies`,
 * `Storage.setCookies`), for the driver's cookie methods (API-8, P0-25b). Internal.
 */
import { domainToASCII } from 'node:url';

import { checkSessionCookie, type CookieSameSite, type SessionCookie } from '@prismtest/core';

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
  /** `Low`, `Medium` or `High` (Chrome's eviction priority). */
  readonly priority?: string;
  /** `Unset`, `NonSecure` or `Secure`: the scheme of the origin that set the cookie. */
  readonly sourceScheme?: string;
  /** The port of the origin that set the cookie; `-1` when unspecified. */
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
  /** Kept when a stored cookie is put back (see {@link restoredCookie}). */
  readonly priority?: string;
  readonly sourceScheme?: string;
  readonly sourcePort?: number;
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

/**
 * A `SessionCookie` as a CDP cookie parameter, after core's `checkSessionCookie` (field types
 * and the store rules Chrome would apply silently): host-only cookies get their domain without
 * a dot, domain cookies with one (a leading dot on `domain` alone also means a domain cookie);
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
  const isDomainCookie = hostOnly === undefined ? domain.startsWith('.') : !hostOnly;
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

/** The host of a stored cookie or parameter: without the leading dot, canonical. */
function hostOf(domain: string): string {
  return canonicalHost(domain.startsWith('.') ? domain.slice(1) : domain);
}

/**
 * Whether a stored cookie has the identity a parameter sets (name, host, path): the same
 * host (Chrome stores a domain cookie for `localhost` or a public suffix as host-only, so a
 * dotted parameter also matches the host-only cookie of the same host; non-ASCII hosts as
 * punycode), and the same path once both are canonicalised loosely (Chrome percent-encodes and
 * resolves paths). Value and flags are not compared.
 *
 * @param stored - From `Storage.getCookies`.
 * @param param - What `Storage.setCookies` was given.
 * @returns `true` when setting `param` would write the stored cookie's slot.
 *
 * @example
 * ```ts
 * sameSlot(
 *   { name: 'sid', value: 'old', domain: 'localhost', path: '/', expires: -1, httpOnly: false, secure: false },
 *   { name: 'sid', value: 'new', domain: '.localhost', path: '/', secure: false, httpOnly: false },
 * ); // true
 * ```
 */
export function sameSlot(stored: CdpCookie, param: CdpCookieParam): boolean {
  if (stored.name !== param.name) return false;
  if (hostOf(stored.domain) !== hostOf(param.domain)) return false;
  if (stored.domain.startsWith('.') && !param.domain.startsWith('.')) return false;
  return stored.path === param.path || loosePath(stored.path) === loosePath(param.path);
}

/**
 * Whether a stored cookie is the one a parameter set: the same slot ({@link sameSlot}), the
 * same value and the same `secure` and `httpOnly` flags (so a cookie the store dropped is not
 * taken for an older cookie that differs only in its flags).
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
  return (
    stored.value === param.value &&
    stored.secure === param.secure &&
    stored.httpOnly === param.httpOnly &&
    sameSlot(stored, param)
  );
}

/**
 * How close to "now" an expiry may be and still count as already past when the store is read
 * back: a cookie that expires between being set and being read back is gone, not dropped.
 */
export const EXPIRY_MARGIN_MS = 1_000;

/**
 * Whether a cookie with this expiry is gone (or about to be) by `now`.
 *
 * @param expires - Epoch seconds as CDP gives it; `undefined` or negative for a session cookie.
 * @param now - Epoch milliseconds.
 * @returns `true` when `expires` is at or before `now` plus {@link EXPIRY_MARGIN_MS}.
 *
 * @example
 * ```ts
 * expiredBy(1, Date.now()); // true
 * expiredBy(undefined, Date.now()); // false
 * ```
 */
export function expiredBy(expires: number | undefined, now: number): boolean {
  return expires !== undefined && expires >= 0 && expires * 1000 <= now + EXPIRY_MARGIN_MS;
}

/**
 * Whether two cookies read from the store are the same cookie with the same contents
 * (name, domain, path, value, flags, priority, expiry).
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
    a.priority === b.priority &&
    a.expires === b.expires
  );
}

/**
 * The CDP parameter that puts a stored cookie back as it was: its expiry, flags, `priority`,
 * `sourceScheme` and `sourcePort` kept. CDP cannot set a creation time, so the cookie comes
 * back as a new one: it moves to the end of the `Cookie` header among cookies of equal path
 * length, and to the back of the eviction order.
 *
 * @param cookie - From `Storage.getCookies`, before the batch.
 * @returns The parameter for `Storage.setCookies`.
 *
 * @example
 * ```ts
 * restoredCookie({ name: 'sid', value: 'v', domain: 'localhost', path: '/', expires: -1, httpOnly: true, secure: false, priority: 'High' });
 * // { name: 'sid', value: 'v', domain: 'localhost', path: '/', secure: false, httpOnly: true, priority: 'High' }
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
    ...(cookie.priority === undefined ? {} : { priority: cookie.priority }),
    ...(cookie.sourceScheme === undefined ? {} : { sourceScheme: cookie.sourceScheme }),
    ...(cookie.sourcePort === undefined ? {} : { sourcePort: cookie.sourcePort }),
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

/**
 * Chrome's cookie limit per registrable domain (`kDomainMaxCookies`): past it, the store
 * evicts that domain's cookies down to 150, silently.
 */
export const DOMAIN_COOKIE_LIMIT = 180;

/**
 * A cookie's key in the store: name, domain as stored (leading dot included) and path.
 *
 * @param cookie - A stored cookie or a parameter.
 * @returns The key.
 *
 * @example
 * ```ts
 * storeKey({ name: 'sid', domain: '.example.com', path: '/' }); // 'sid\u0000.example.com\u0000/'
 * ```
 */
export function storeKey(cookie: {
  readonly name: string;
  readonly domain: string;
  readonly path: string;
}): string {
  return `${cookie.name}\u0000${cookie.domain}\u0000${cookie.path}`;
}

/**
 * The group of hosts whose cookies Chrome counts and evicts together, approximated without
 * the public suffix list as the host's last two labels (`a.shop.example.com` →
 * `example.com`; `x.co.uk` → `co.uk`, wider than the real group, which only makes an undo
 * consider more cookies). IP addresses and single-label hosts are their own group.
 *
 * @param domain - A cookie domain, with or without the leading dot.
 * @returns The group.
 *
 * @example
 * ```ts
 * siteGroup('.a.example.com'); // 'example.com'
 * siteGroup('127.0.0.1'); // '127.0.0.1'
 * ```
 */
export function siteGroup(domain: string): string {
  const host = hostOf(domain);
  if (/^[\d.]+$/.test(host) || host.includes(':')) return host;
  return host.split('.').slice(-2).join('.');
}

/** One cookie to put back when a `setCookies` batch is undone. */
export interface CookieUndoStep {
  /** The {@link storeKey} the step acts on. */
  readonly key: string;
  /** The cookie's name, for messages (never its value). */
  readonly name: string;
  /** What the store held at `key` when it was read back after the batch; `undefined` when nothing. */
  readonly found: CdpCookie | undefined;
  /** The cookie to put back at `key`; `undefined` to remove the cookie. */
  readonly restore: CdpCookie | undefined;
  /** The `Storage.setCookies` parameter that does it. */
  readonly param: CdpCookieParam;
}

/**
 * The steps that undo a `setCookies` batch, scoped so that what the page or its server did
 * meanwhile is left alone:
 *
 * - a cookie in a slot the batch wrote ({@link sameSlot}) that is new since `before` is
 *   removed; one that changed is put back as it was; one that disappeared (an already-expired
 *   cookie of the batch removed it) is put back;
 * - a cookie outside the batch's slots is put back only when it disappeared from a domain
 *   group ({@link siteGroup}) where the batch added cookies and the count went past
 *   {@link DOMAIN_COOKIE_LIMIT}, which is when Chrome evicts. Other changes are not the
 *   batch's doing and stay.
 *
 * A cookie to put back whose expiry has passed by `now` is skipped (the store would not hold
 * it). The page can still change a slot of the batch between `before` and the read-back; such a
 * change is undone like the batch's own.
 *
 * @param params - The batch as sent.
 * @param before - The store before the batch.
 * @param after - The store read back after the batch.
 * @param now - Epoch milliseconds.
 * @returns The steps, in store order.
 *
 * @example
 * ```ts
 * const sid = { name: 'sid', value: 'new', domain: 'localhost', path: '/', expires: -1, httpOnly: false, secure: false };
 * planCookieUndo([{ ...sid, secure: false }], [], [sid], Date.now()); // one step: remove sid
 * ```
 */
export function planCookieUndo(
  params: readonly CdpCookieParam[],
  before: readonly CdpCookie[],
  after: readonly CdpCookie[],
  now: number,
): CookieUndoStep[] {
  const inBatch = (c: CdpCookie): boolean => params.some((p) => sameSlot(c, p));
  const previous = new Map(before.map((c) => [storeKey(c), c]));
  const current = new Map(after.map((c) => [storeKey(c), c]));
  const steps: CookieUndoStep[] = [];
  const restore = (key: string, found: CdpCookie | undefined, old: CdpCookie): void => {
    if (expiredBy(old.session === true ? undefined : old.expires, now)) return;
    steps.push({ key, name: old.name, found, restore: old, param: restoredCookie(old) });
  };

  const inserted = new Map<string, number>();
  for (const [key, c] of current) {
    if (!inBatch(c)) continue;
    const old = previous.get(key);
    if (old === undefined) {
      const group = siteGroup(c.domain);
      inserted.set(group, (inserted.get(group) ?? 0) + 1);
      steps.push({ key, name: c.name, found: c, restore: undefined, param: expiredCookie(c) });
    } else if (!sameStoredCookie(c, old)) {
      restore(key, c, old);
    }
  }

  const counts = new Map<string, number>();
  for (const c of before) {
    const group = siteGroup(c.domain);
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  const evicting = (group: string): boolean => {
    const added = inserted.get(group) ?? 0;
    return added > 0 && (counts.get(group) ?? 0) + added > DOMAIN_COOKIE_LIMIT;
  };
  for (const [key, old] of previous) {
    if (current.has(key)) continue;
    if (inBatch(old) || evicting(siteGroup(old.domain))) restore(key, undefined, old);
  }
  return steps;
}

/**
 * Whether the store, read after an undo, shows a step done: the cookie put back (same
 * contents; expiry within a second, which a round trip through the store may round), or no
 * cookie at the key for a removal or a cookie that has expired since.
 *
 * @param step - The step.
 * @param stored - The cookie now at `step.key`, if any.
 * @param now - Epoch milliseconds.
 * @returns `true` when the step is confirmed.
 *
 * @example
 * ```ts
 * undoHeld(step, undefined, Date.now()); // true for a removal
 * ```
 */
export function undoHeld(
  step: CookieUndoStep,
  stored: CdpCookie | undefined,
  now: number,
): boolean {
  const want = step.restore;
  if (want === undefined || expiredBy(want.session === true ? undefined : want.expires, now)) {
    return stored === undefined;
  }
  if (stored === undefined) return false;
  const session = (c: CdpCookie): boolean => c.session === true || !(c.expires >= 0);
  return (
    stored.value === want.value &&
    stored.secure === want.secure &&
    stored.httpOnly === want.httpOnly &&
    stored.sameSite === want.sameSite &&
    session(stored) === session(want) &&
    (session(want) || Math.abs(stored.expires - want.expires) < 1)
  );
}
