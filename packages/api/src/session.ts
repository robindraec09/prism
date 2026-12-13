import { inspect } from 'node:util';

import { PrismError } from '@prismtest/core';

import type { HttpClient } from './client.js';
import { CookieJar, type CookieSameSite } from './cookies.js';
import { MASK } from './mask.js';

/**
 * A cookie as plain data, in the shape browsers and drivers use, so an auth
 * session can move between the `api` client and a UI test (API-8).
 *
 * Mapping for drivers: a host-only cookie is set for exactly `domain` (CDP
 * `Network.setCookie` with `url`, WebDriver BiDi `storage.setCookie` without a
 * leading dot); a domain cookie for `domain` and its subdomains (CDP and BiDi
 * `domain: '.' + domain`). `expires` is epoch **milliseconds** (CDP uses
 * seconds).
 *
 * @example
 * ```ts
 * import type { SessionCookie } from '@prismtest/api';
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
 * An auth session taken from an `api` client: its cookies as plain data
 * (API-8). `JSON.stringify` and `console.log` show cookie values as `***`;
 * read `session.cookies[i].value` in code.
 *
 * @example
 * ```ts
 * test('order shows in the app', async ({ api, app }) => {
 *   await api.post('/login', { form: { user: 'ada', password: process.env.PASSWORD } });
 *   const session = api.session; // the cookies the login set
 *   await applySession(app, session);
 * });
 * ```
 */
export class ApiSession {
  /**
   * The cookies, oldest first, frozen, with every default filled in
   * (`hostOnly`, `path`, `secure`, `httpOnly` are always set).
   */
  readonly cookies: readonly SessionCookie[];

  /**
   * @param cookies - The cookies. Missing fields get their defaults
   *   (`hostOnly: true`, `path: '/'`, `secure` and `httpOnly` `false`).
   *
   * @example
   * ```ts
   * const session = new ApiSession([{ name: 'sid', value: 'abc', domain: 'localhost' }]);
   * ```
   */
  constructor(cookies: readonly SessionCookie[]) {
    this.cookies = Object.freeze(
      cookies.map((c) =>
        Object.freeze({
          name: c.name,
          value: c.value,
          domain: c.domain.replace(/^\./, '').toLowerCase(),
          hostOnly: c.hostOnly ?? true,
          path: c.path ?? '/',
          ...(c.expires === undefined ? {} : { expires: c.expires }),
          secure: c.secure ?? false,
          httpOnly: c.httpOnly ?? false,
          ...(c.sameSite === undefined ? {} : { sameSite: c.sameSite }),
        }),
      ),
    );
  }

  /** Masked form for logs: cookie values are `***`. */
  toJSON(): unknown {
    return { cookies: this.cookies.map((c) => ({ ...c, value: MASK })) };
  }

  /** @internal Masks values in `console.log`. */
  [inspect.custom](depth: number, options: object, inspectFn: typeof inspect): string {
    return `ApiSession ${inspectFn(this.toJSON(), { ...options, depth })}`;
  }
}

function jarOf(source: HttpClient | CookieJar, fn: string): CookieJar {
  if (source instanceof CookieJar) return source;
  const jar = (source as Partial<HttpClient> | undefined)?.cookies;
  if (jar instanceof CookieJar) return jar;
  throw new PrismError({
    code: 'invalid-request',
    message: `${fn}() needs a client with cookies on, but this client has none. Create it with createHttpClient({ cookies: true }) (the api fixture has cookies on unless use.api.cookies is false).`,
    retryable: false,
  });
}

/**
 * Takes the current auth session of a client (its cookie jar) as plain data,
 * to hand to a UI test or another client (API-8). Expired cookies are left
 * out. The `api` fixture's `api.session` is the same as `exportSession(api)`.
 *
 * @param source - A client created with `cookies: true` (or a `CookieJar`).
 * @returns The session.
 * @throws PrismError `invalid-request` when the client has no cookie jar.
 *
 * @example
 * ```ts
 * import { createHttpClient, exportSession } from '@prismtest/api';
 *
 * const api = createHttpClient({ baseURL, cookies: true });
 * await api.post('/login', { form: { user: 'ada', password } });
 * exportSession(api).cookies.map((c) => c.name); // ['sid']
 * ```
 */
export function exportSession(source: HttpClient | CookieJar): ApiSession {
  return new ApiSession(
    jarOf(source, 'exportSession')
      .all()
      .map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        hostOnly: c.hostOnly,
        path: c.path,
        ...(c.expires === undefined ? {} : { expires: c.expires }),
        secure: c.secure,
        httpOnly: c.httpOnly,
        ...(c.sameSite === undefined ? {} : { sameSite: c.sameSite }),
      })),
  );
}

const UNSAFE_IN_COOKIE = /[;\r\n\0]/;

/**
 * Adds a session's cookies to a client's jar, for example cookies read from
 * a browser after a UI login, so API calls run as the same user (API-8).
 * Cookies are stored with the jar's usual rules (RFC 6265); invalid ones are
 * skipped, as are expired ones and ones with `;`, CR, LF or NUL in the name,
 * value, path or SameSite (or `=` in the name).
 *
 * @param target - A client created with `cookies: true` (or a `CookieJar`).
 * @param session - An {@link ApiSession} or plain {@link SessionCookie}s.
 * @returns How many cookies were stored.
 * @throws PrismError `invalid-request` when the client has no cookie jar.
 *
 * @example
 * ```ts
 * import { importSession } from '@prismtest/api';
 *
 * importSession(api, [{ name: 'sid', value: sidFromBrowser, domain: 'localhost', httpOnly: true }]);
 * await api.get('/me'); // sends sid
 * ```
 */
export function importSession(
  target: HttpClient | CookieJar,
  session: ApiSession | readonly SessionCookie[],
): number {
  const jar = jarOf(target, 'importSession');
  const cookies = session instanceof ApiSession ? session.cookies : session;
  let stored = 0;
  for (const c of cookies) {
    if (typeof c.name !== 'string' || typeof c.value !== 'string' || typeof c.domain !== 'string') {
      continue;
    }
    const domain = c.domain.replace(/^\./, '').toLowerCase();
    if (domain === '' || /[\s;,/]/.test(domain)) continue;
    if (c.expires !== undefined && !(c.expires > Date.now())) continue;
    // The cookie is stored through a built Set-Cookie line: a `;`, CR, LF or NUL in a
    // field would end it early or add attributes of the caller's choosing (Domain=, Path=).
    if (
      c.name === '' ||
      c.name.includes('=') ||
      UNSAFE_IN_COOKIE.test(c.name) ||
      UNSAFE_IN_COOKIE.test(c.value) ||
      (c.path !== undefined && (typeof c.path !== 'string' || UNSAFE_IN_COOKIE.test(c.path))) ||
      (c.sameSite !== undefined &&
        (typeof c.sameSite !== 'string' || UNSAFE_IN_COOKIE.test(c.sameSite)))
    ) {
      continue;
    }
    let header = `${c.name}=${c.value}`;
    if (c.hostOnly === false) header += `; Domain=${domain}`;
    header += `; Path=${c.path ?? '/'}`;
    if (c.expires !== undefined) header += `; Expires=${new Date(c.expires).toUTCString()}`;
    if (c.secure === true) header += '; Secure';
    if (c.httpOnly === true) header += '; HttpOnly';
    if (c.sameSite !== undefined) header += `; SameSite=${c.sameSite}`;
    // https, so Secure cookies are accepted; the host is the cookie's own domain.
    const host = domain.includes(':') ? `[${domain.replace(/^\[|\]$/g, '')}]` : domain;
    let url: URL;
    try {
      url = new URL(`https://${host}${c.path?.startsWith('/') === true ? c.path : '/'}`);
    } catch {
      continue;
    }
    if (jar.setCookie(header, url)) stored++;
  }
  return stored;
}

/**
 * What a UI session needs to take part in session sharing: setting cookies
 * in the browser or WebView, and reading them back. This is the host-side
 * seam for API-8; drivers implement it on their session (see
 * docs/design/api-testing.md §6).
 *
 * @example
 * ```ts
 * import type { SessionCookieStore } from '@prismtest/api';
 *
 * const store: SessionCookieStore = {
 *   setCookies: async (cookies) => { await cdp.send('Network.setCookies', { cookies: toCdp(cookies) }); },
 *   getCookies: async () => fromCdp(await cdp.send('Storage.getCookies')),
 * };
 * ```
 */
export interface SessionCookieStore {
  setCookies(cookies: readonly SessionCookie[]): Promise<void>;
  getCookies?(): Promise<readonly SessionCookie[]>;
}

function storeOf(target: unknown, fn: string): SessionCookieStore {
  const candidates: unknown[] = [target];
  if (typeof target === 'object' && target !== null && 'session' in target) {
    candidates.push((target as { session: unknown }).session);
  }
  for (const c of candidates) {
    if (
      typeof c === 'object' &&
      c !== null &&
      typeof (c as Partial<SessionCookieStore>).setCookies === 'function'
    ) {
      return c as SessionCookieStore;
    }
  }
  throw new PrismError({
    code: 'unsupported',
    message:
      `${fn}() needs an app whose driver can read and set cookies, and this one cannot yet. ` +
      'Cookie support in the web driver is a follow-up of P0-25 (docs/design/api-testing.md §6). ' +
      'Until then, sign in through the UI, or pass an object with setCookies()/getCookies().',
    retryable: false,
  });
}

/**
 * Hands an API session to a UI test (API-8): sets the session's cookies in
 * the app's browser or WebView, so the app is signed in as the API user.
 * Navigate (or reload) afterwards for the page to send them.
 *
 * Works with any target that has `setCookies()`, on itself or on its
 * `session` (an `App`). **No bundled driver has it yet** (follow-up); until
 * then this rejects with `unsupported`.
 *
 * @param target - An `App`, a driver session, or a {@link SessionCookieStore}.
 * @param session - The session, for example `api.session`.
 * @throws PrismError `unsupported` when the target cannot set cookies.
 *
 * @example
 * ```ts
 * import { applySession } from 'prismtest/api';
 *
 * test('order shows in the app', async ({ api, app }) => {
 *   await api.post('/login', { form: { user: 'ada', password: process.env.PASSWORD } });
 *   await applySession(app, api.session);
 *   await app.navigate('/orders');
 * });
 * ```
 */
export async function applySession(target: unknown, session: ApiSession): Promise<void> {
  await storeOf(target, 'applySession').setCookies(session.cookies);
}

/**
 * Reads the auth session of a UI test (API-8): the cookies of the app's
 * browser or WebView, for example after signing in through the UI. Pass the
 * result to {@link importSession} to make API calls as that user.
 *
 * @param source - An `App`, a driver session, or a {@link SessionCookieStore} with `getCookies()`.
 * @returns The session.
 * @throws PrismError `unsupported` when the source cannot read cookies.
 *
 * @example
 * ```ts
 * import { importSession, readSession } from 'prismtest/api';
 *
 * importSession(api, await readSession(app));
 * ```
 */
export async function readSession(source: unknown): Promise<ApiSession> {
  const store = storeOf(source, 'readSession');
  if (typeof store.getCookies !== 'function') {
    throw new PrismError({
      code: 'unsupported',
      message: 'readSession() needs a target with getCookies(); this one can only set cookies.',
      retryable: false,
    });
  }
  return new ApiSession(await store.getCookies());
}
