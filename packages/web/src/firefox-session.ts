import {
  PrismError,
  checkSessionCookie,
  compileCookieFilter,
  hideCookieValueInInspect,
  isHostOnlyCookie,
  maskUrl,
  registerCookieSecrets,
  type ActionOptions,
  type ActionResult,
  type CallOptions,
  type Capability,
  type CookieFilter,
  type CookieSameSite,
  type DriverSession,
  type Screenshot,
  type ScreenshotOptions,
  type SessionCookie,
  type SessionInfo,
  type Target,
  type TreeOptions,
  type UiSnapshot,
} from '@prismtest/core';

import { BidiError, type BidiConnection } from './bidi/connection.js';
import { CallGate } from './call-gate.js';
import { imageSize } from './image.js';
import { urlScheme } from './session.js';

/** Default bounds of one call (protocol.md §11), as for Chromium. */
const TIMEOUTS = { call: 10_000, navigate: 30_000 } as const;
/** How long the next `navigate` waits for the navigation that cancelled a timed-out one. */
const STOP_WAIT_MS = 2_000;
/**
 * Where a timed-out `navigate` sends the tab, to cancel its load: an empty page. Not
 * `about:blank`, which Firefox commits in the content process without cancelling a load the
 * parent process runs (seen on Linux CI with Firefox 162).
 */
export const CANCELLED_NAVIGATION_URL = 'data:text/html,';

/** URL schemes Firefox loads in a page itself; others it would hand to the system or refuse. */
const LOADED_SCHEMES: ReadonlySet<string> = new Set([
  'http',
  'https',
  'file',
  'data',
  'about',
  'blob',
  'view-source',
]);

/** HTTP statuses that leave the current page in place (no content to show). */
const NO_CONTENT_STATUSES: ReadonlySet<number> = new Set([204, 205]);

/**
 * Firefox's error names for a navigation that a different URL would not fix: a blocked port,
 * a malformed URL or a scheme it does not know.
 */
const BAD_URL_ERRORS = [
  'deniedPortAccess',
  'NS_ERROR_PORT_ACCESS_NOT_ALLOWED',
  'NS_ERROR_MALFORMED_URI',
  'NS_ERROR_UNKNOWN_PROTOCOL',
];

/** Firefox's name for a load it gave up: a 204/205 response, or a real abort. */
const ABORTED = 'NS_BINDING_ABORTED';

/**
 * The Firefox error name in a failed `browsingContext.navigate` message, for example
 * `NS_ERROR_CONNECTION_REFUSED` from `Error: NS_ERROR_CONNECTION_REFUSED`.
 *
 * @param detail - The BiDi error message.
 * @returns The name, or the message as it is when it has no `Error: ` prefix.
 *
 * @example
 * ```ts
 * navigationErrorText('Error: NS_ERROR_UNKNOWN_HOST'); // 'NS_ERROR_UNKNOWN_HOST'
 * ```
 */
export function navigationErrorText(detail: string): string {
  return detail.replace(/^Error:\s*/, '').trim();
}

/**
 * What a failed `browsingContext.navigate` means for `navigate` (protocol.md §6.3), given the
 * status of the main document's last response seen during the call:
 *
 * - `stays`: a 204/205 response, which Firefox gives up as `NS_BINDING_ABORTED`; the page stays
 *   and `navigate` succeeds. (A download answers with success, so it never gets here.)
 * - `invalid-request`: BiDi `invalid argument` (a malformed URL), or a blocked port, malformed
 *   URL or unknown scheme.
 * - `navigation-failed`: a network or load failure (DNS, refused or reset connection, TLS, a
 *   real abort).
 *
 * @param error - The BiDi error code.
 * @param detail - The BiDi error message.
 * @param documentStatus - Status of the main document's last response, if one was seen.
 * @returns The outcome.
 *
 * @example
 * ```ts
 * firefoxNavigationOutcome('unknown error', 'Error: NS_ERROR_CONNECTION_REFUSED', undefined);
 * // 'navigation-failed'
 * ```
 */
export function firefoxNavigationOutcome(
  error: string,
  detail: string,
  documentStatus: number | undefined,
): 'stays' | 'invalid-request' | 'navigation-failed' {
  if (error === 'invalid argument') return 'invalid-request';
  const text = navigationErrorText(detail);
  if (BAD_URL_ERRORS.some((name) => text.startsWith(name))) return 'invalid-request';
  if (
    text.startsWith(ABORTED) &&
    documentStatus !== undefined &&
    NO_CONTENT_STATUSES.has(documentStatus)
  ) {
    return 'stays';
  }
  return 'navigation-failed';
}

/**
 * A cookie as WebDriver BiDi `storage.getCookies` returns it. Firefox reports a domain cookie's
 * domain with a leading dot and a host-only cookie's without one.
 */
export interface BidiCookie {
  readonly name: string;
  readonly value: { readonly type: 'string' | 'base64'; readonly value: string };
  readonly domain: string;
  readonly path: string;
  readonly size?: number;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite: string;
  /** Seconds since the epoch; absent for a session cookie. */
  readonly expiry?: number;
}

/** A cookie as `storage.setCookie` takes it. */
export interface BidiPartialCookie {
  readonly name: string;
  readonly value: { readonly type: 'string'; readonly value: string };
  readonly domain: string;
  readonly path: string;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite?: 'strict' | 'lax' | 'none';
  readonly expiry?: number;
}

const SAME_SITE_IN: Readonly<Record<string, CookieSameSite>> = {
  strict: 'Strict',
  lax: 'Lax',
  none: 'None',
};

function cookieValue(value: BidiCookie['value']): string {
  return value.type === 'base64'
    ? Buffer.from(value.value, 'base64').toString('latin1')
    : value.value;
}

/**
 * A BiDi cookie as a `SessionCookie`: the leading dot of a domain cookie dropped
 * (`hostOnly: false`), `expiry` from seconds to epoch milliseconds, `sameSite` `default`
 * (Firefox's "not set") left out. Its value shows as `***` in `console.log`.
 *
 * @param cookie - From `storage.getCookies`.
 * @returns The plain cookie.
 *
 * @example
 * ```ts
 * fromBidiCookie({ name: 'sid', value: { type: 'string', value: 'v' }, domain: '.example.com', path: '/', httpOnly: true, secure: false, sameSite: 'default' });
 * // { name: 'sid', value: 'v', domain: 'example.com', hostOnly: false, path: '/', secure: false, httpOnly: true }
 * ```
 */
export function fromBidiCookie(cookie: BidiCookie): SessionCookie {
  const domainCookie = cookie.domain.startsWith('.');
  const sameSite = SAME_SITE_IN[cookie.sameSite];
  return hideCookieValueInInspect({
    name: cookie.name,
    value: cookieValue(cookie.value),
    domain: domainCookie ? cookie.domain.slice(1) : cookie.domain,
    hostOnly: !domainCookie,
    path: cookie.path,
    ...(typeof cookie.expiry === 'number' ? { expires: cookie.expiry * 1000 } : {}),
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    ...(sameSite === undefined ? {} : { sameSite }),
  });
}

/**
 * A `SessionCookie` as a `storage.setCookie` parameter, after core's `checkSessionCookie`:
 * host-only cookies get their domain without a dot, domain cookies with one; `expires` goes to
 * whole seconds (rounded up, so a cookie never expires early). A cookie that has already
 * expired gets `expiry: 1`, which removes the stored cookie it matches and stores nothing.
 *
 * @param cookie - The cookie to set.
 * @param index - Its position, for error messages.
 * @param now - The current time in epoch milliseconds.
 * @returns The BiDi parameter.
 * @throws PrismError `invalid-request` naming the field.
 *
 * @example
 * ```ts
 * toBidiCookie({ name: 'sid', value: 'v', domain: 'localhost' }, 0);
 * // { name: 'sid', value: { type: 'string', value: 'v' }, domain: 'localhost', path: '/', httpOnly: false, secure: false }
 * ```
 */
export function toBidiCookie(
  cookie: SessionCookie,
  index: number,
  now: number = Date.now(),
): BidiPartialCookie {
  checkSessionCookie(cookie, index);
  const { name, value, domain, hostOnly, path, expires, secure, httpOnly, sameSite } = cookie;
  const bare = domain.replace(/^\./, '').toLowerCase();
  const isDomainCookie = !isHostOnlyCookie({
    domain,
    ...(hostOnly === undefined ? {} : { hostOnly }),
  });
  return {
    name,
    value: { type: 'string', value },
    domain: isDomainCookie ? `.${bare}` : bare,
    path: path ?? '/',
    httpOnly: httpOnly ?? false,
    secure: secure ?? false,
    ...(sameSite === undefined
      ? {}
      : { sameSite: sameSite.toLowerCase() as 'strict' | 'lax' | 'none' }),
    ...(expires === undefined ? {} : { expiry: expires <= now ? 1 : Math.ceil(expires / 1000) }),
  };
}

/** Name, domain (as stored) and path: what identifies a stored cookie. */
function sameKey(a: { name: string; domain: string; path: string }, b: typeof a): boolean {
  return (
    a.name === b.name && a.domain.toLowerCase() === b.domain.toLowerCase() && a.path === b.path
  );
}

/** A stored cookie as the parameter that sets it again exactly. */
function restoredCookie(cookie: BidiCookie): BidiPartialCookie {
  const sameSite = SAME_SITE_IN[cookie.sameSite];
  return {
    name: cookie.name,
    value: { type: 'string', value: cookieValue(cookie.value) },
    domain: cookie.domain,
    path: cookie.path,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    ...(sameSite === undefined
      ? {}
      : { sameSite: sameSite.toLowerCase() as 'strict' | 'lax' | 'none' }),
    ...(typeof cookie.expiry === 'number' ? { expiry: cookie.expiry } : {}),
  };
}

/**
 * The browser process a session launched, for tests: its PID and temporary profile folder
 * (both gone after `close()`), and a promise settled by the time `close()` resolves.
 */
export interface FirefoxBrowserProcess {
  readonly pid: number | undefined;
  readonly userDataDir: string;
  readonly exited: Promise<void>;
}

/**
 * What {@link FirefoxSession} needs from the launcher.
 *
 * @example
 * ```ts
 * import type { FirefoxSessionInit } from './firefox-session.js'; // internal module
 *
 * declare const init: FirefoxSessionInit;
 * init.context; // the top-level browsing context the session drives
 * ```
 */
export interface FirefoxSessionInit {
  readonly bidi: BidiConnection;
  /** The top-level browsing context (tab) the session drives. */
  readonly context: string;
  readonly info: SessionInfo;
  readonly browserProcess?: FirefoxBrowserProcess;
  /** Ends the browser: `browser.close`, then the process teardown. Called once by `close()`. */
  readonly shutdown: () => Promise<void>;
}

/**
 * A live Firefox tab driven over WebDriver BiDi: the Firefox implementation of `DriverSession`
 * (`@prismtest/core`, WEB-2). Created by {@link firefox}'s `launch`.
 *
 * Part 1 scope (P1-21): `navigate`, `screenshot`, `getCookies`, `setCookies`, `clearCookies` and
 * `close`, on one tab. `tree` and `tap` (required members) answer `unsupported` until the
 * normalised tree and actions follow (P1-22, P1-23); core's `app.find`, `app.tap` and friends
 * report that error.
 *
 * @example
 * ```ts
 * import { firefox } from '@prismtest/web';
 *
 * const session = await firefox.launch({ headless: true });
 * await session.navigate?.('data:text/html,<h1>Hello</h1>');
 * const png = await session.screenshot();
 * await session.close();
 * ```
 */
export class FirefoxSession implements DriverSession {
  readonly info: SessionInfo;
  readonly capabilities: ReadonlySet<Capability> = new Set<Capability>();
  /** The browser process this session launched (not part of `DriverSession`); for tests. */
  readonly browserProcess: FirefoxBrowserProcess | undefined;
  private readonly bidi: BidiConnection;
  private readonly context: string;
  private readonly gate = new CallGate();
  private readonly shutdown: () => Promise<void>;
  private closing: Promise<void> | undefined;
  /**
   * The navigation to {@link CANCELLED_NAVIGATION_URL} sent after a `navigate` that timed out or was cancelled
   * mid-load, to cancel that load. The next `navigate` waits for it (at most
   * {@link STOP_WAIT_MS}), so the two cannot overtake each other.
   */
  private stopping: Promise<unknown> | undefined;

  /** @param init - Connection, browsing context and session details from the launcher. */
  constructor(init: FirefoxSessionInit) {
    this.bidi = init.bidi;
    this.context = init.context;
    this.info = init.info;
    this.browserProcess = init.browserProcess;
    this.shutdown = init.shutdown;
    init.bidi.onClose(() =>
      this.gate.fail(
        new PrismError({
          code: 'app-crashed',
          message:
            "The browser closed its WebDriver BiDi connection. Launch a new session; the browser's log may say why.",
        }),
      ),
    );
  }

  // -------------------------------------------------------------------------
  // DriverSession
  // -------------------------------------------------------------------------

  readonly tree = (options?: TreeOptions): Promise<UiSnapshot> =>
    this.gate.run('tree.get', options, TIMEOUTS.call, () =>
      Promise.reject(this.notYet('tree.get')),
    );

  readonly tap = (_target: Target, options?: ActionOptions): Promise<ActionResult> =>
    this.gate.run('action.tap', options, TIMEOUTS.call, () =>
      Promise.reject(this.notYet('action.tap')),
    );

  /**
   * Opens `url` in the tab and waits for its `load` event (`browsingContext.navigate` with
   * `wait: 'complete'`). HTTP error statuses load a page and succeed; a download or a 204/205
   * response leaves the page in place and succeeds. While an `http`/`https` navigation runs the
   * session listens to `network.responseStarted` for this tab only, to tell a 204/205 from a
   * real abort, and stops listening before it returns. When the call times out or is
   * cancelled while the load runs, the load is cancelled by a navigation to an empty
   * `data:text/html,` page (BiDi cannot stop a load), which the tab then shows; a late response cannot
   * replace the page under the next call.
   *
   * @param url - An absolute `http`, `https`, `file`, `data`, `about` or `blob` URL.
   * @param options - The call's `timeoutMs` (default 30 s) and `signal`.
   * @throws `PrismError` `invalid-request` (bad URL, scheme or blocked port), `navigation-failed`,
   *   `timeout`, `cancelled`, `app-crashed`.
   *
   * @example
   * ```ts
   * await session.navigate('http://localhost:3000/login');
   * ```
   */
  readonly navigate = (url: string, options?: CallOptions): Promise<void> =>
    this.gate.run('navigate', options, TIMEOUTS.navigate, async (signal) => {
      // Every URL that leaves this method, in a message or in details, is masked (§11 rule 9).
      const masked = maskUrl(url);
      const scheme = urlScheme(url);
      if (scheme !== undefined && !LOADED_SCHEMES.has(scheme)) {
        throw new PrismError({
          code: 'invalid-request',
          message: `Cannot open ${JSON.stringify(masked)}: the scheme "${scheme}:" is not one a browser page loads. Use an absolute http, https, file, data or about URL (for example http://localhost:3000/ rather than localhost:3000/).`,
          details: { url: masked, scheme },
        });
      }
      // Only an HTTP response can be a 204/205; other schemes skip the round trips.
      const watch = scheme === 'http' || scheme === 'https';
      let documentStatus: number | undefined;
      const offResponse = watch
        ? this.bidi.on('network.responseStarted', (params) => {
            if (params['context'] !== this.context || typeof params['navigation'] !== 'string') {
              return;
            }
            const status = (params['response'] as { status?: unknown } | undefined)?.status;
            if (typeof status === 'number') documentStatus = status;
          })
        : () => undefined;
      /** `undefined`: not subscribed; `null`: subscribed (or maybe, if aborted) without an ID. */
      let subscription: string | null | undefined;
      let navigating = false;
      try {
        if (this.stopping !== undefined) {
          await this.stopping;
          this.stopping = undefined;
        }
        if (watch) {
          try {
            subscription = null;
            const answer = await this.bidi.send<{ subscription?: unknown }>(
              'session.subscribe',
              { events: ['network.responseStarted'], contexts: [this.context] },
              { signal },
            );
            if (typeof answer.subscription === 'string') subscription = answer.subscription;
          } catch (err) {
            // Without the events a 204/205 fails as an abort; everything else works the same.
            if (!(err instanceof BidiError) || err.disconnected) throw err;
            subscription = undefined;
          }
        }
        try {
          navigating = true;
          await this.bidi.send(
            'browsingContext.navigate',
            { context: this.context, url, wait: 'complete' },
            { signal },
          );
          navigating = false;
        } catch (err) {
          // Still `navigating` when the call timed out or was cancelled: the load goes on.
          if (signal.aborted) throw err;
          navigating = false;
          if (!(err instanceof BidiError) || err.disconnected) throw err;
          const outcome = firefoxNavigationOutcome(err.error, err.detail, documentStatus);
          if (outcome === 'stays') return;
          const errorText = navigationErrorText(err.detail);
          if (outcome === 'invalid-request') {
            throw new PrismError({
              code: 'invalid-request',
              message:
                err.error === 'invalid argument'
                  ? `Cannot open ${JSON.stringify(masked)}: it is not a valid URL.`
                  : `Cannot open ${JSON.stringify(masked)}: ${errorText}. Check the URL and its scheme; the browser opens http, https, file, data and about URLs on unblocked ports.`,
              details: { url: masked, errorText },
              cause: err,
            });
          }
          throw new PrismError({
            code: 'navigation-failed',
            message: `Could not load ${masked}: ${errorText}. Check that the server is running and that the base URL is right; start the server before the tests (a readiness check in the runner configuration), auto-wait does not wait for servers.`,
            details: { url: masked, errorText },
            cause: err,
          });
        }
      } finally {
        offResponse();
        if (navigating && !this.bidi.closed) {
          // browsingContext.navigate has not answered: the call timed out or was cancelled
          // while the page loaded. BiDi has no command to stop a load, and neither
          // `window.stop()` in the page nor a navigation to about:blank cancels a load that
          // Firefox's parent process runs until it commits (both seen on Linux CI with Firefox
          // 162). Another navigation the parent runs does: the tab goes to an empty data: page,
          // without waiting for it, so a late response cannot replace the page under the next
          // call.
          this.stopping = this.bidi
            .send(
              'browsingContext.navigate',
              { context: this.context, url: CANCELLED_NAVIGATION_URL, wait: 'none' },
              { signal: AbortSignal.timeout(STOP_WAIT_MS) },
            )
            .catch(() => undefined);
        }
        if (subscription !== undefined && !this.bidi.closed) {
          // Awaited when the call ends normally, so no network event of this tab is streamed
          // after navigate returns; sent without waiting when it timed out or was cancelled (a
          // subscribe still in flight then is undone by its events and context).
          const unsubscribe = this.bidi
            .send(
              'session.unsubscribe',
              subscription === null
                ? { events: ['network.responseStarted'], contexts: [this.context] }
                : { subscriptions: [subscription] },
            )
            .catch(() => undefined);
          if (!signal.aborted) await unsubscribe;
        }
      }
    });

  /**
   * Captures the tab's viewport (or a region of it, in DIP relative to the viewport) with
   * `browsingContext.captureScreenshot`.
   *
   * @param options - `format` (`png` default, or `jpeg` with `quality` 1–100), `region`, and
   *   the call's `timeoutMs` and `signal`.
   * @returns The image, its size in device pixels and the page's `devicePixelRatio`.
   * @throws `PrismError` `invalid-request` for an empty region, `timeout`, `cancelled`.
   *
   * @example
   * ```ts
   * const shot = await session.screenshot({ format: 'jpeg', quality: 80 });
   * ```
   */
  readonly screenshot = (options?: ScreenshotOptions): Promise<Screenshot> =>
    this.gate.run('screen.screenshot', options, TIMEOUTS.call, async (signal) => {
      const format = options?.format ?? 'png';
      const region = options?.region;
      if (region !== undefined && !(region.width > 0 && region.height > 0)) {
        throw new PrismError({
          code: 'invalid-request',
          message: `Screenshot region must have a positive width and height, got ${region.width}x${region.height}.`,
        });
      }
      const params: Record<string, unknown> = {
        context: this.context,
        origin: 'viewport',
        format:
          format === 'jpeg'
            ? {
                type: 'image/jpeg',
                ...(options?.quality === undefined ? {} : { quality: options.quality / 100 }),
              }
            : { type: 'image/png' },
      };
      if (region !== undefined) {
        params['clip'] = {
          type: 'box',
          x: region.x,
          y: region.y,
          width: region.width,
          height: region.height,
        };
      }
      const scale = await this.devicePixelRatio(signal);
      const { data } = await this.bidi.send<{ data: string }>(
        'browsingContext.captureScreenshot',
        params,
        { signal },
      );
      const bytes = new Uint8Array(Buffer.from(data, 'base64'));
      const size = imageSize(bytes) ?? { width: 0, height: 0 };
      return {
        format,
        width: size.width,
        height: size.height,
        scale,
        rotation: 0,
        ...(region === undefined ? {} : { region }),
        capturedAt: new Date().toISOString(),
        data: bytes,
      };
    });

  /**
   * Reads the browser's cookies (`storage.getCookies`, every site of the default partition),
   * filtered by `filter`. Values are registered with core's `registerCookieSecrets`, so
   * reports mask them.
   *
   * @param filter - Which cookies, plus the call's `timeoutMs` (default 10 s) and `signal`.
   * @returns The cookies, `expires` in epoch milliseconds.
   * @throws `PrismError` `invalid-request` for an invalid filter, `timeout`, `cancelled`.
   *
   * @example
   * ```ts
   * const [sid] = await session.getCookies({ urls: ['http://localhost:3000/'], name: 'sid' });
   * ```
   */
  readonly getCookies = (filter?: CookieFilter): Promise<readonly SessionCookie[]> =>
    this.gate.run('cookies.get', filter, TIMEOUTS.call, async (signal) => {
      const matches = compileCookieFilter(filter);
      const all = (await this.storedCookies(signal)).map(fromBidiCookie);
      const cookies = matches === undefined ? all : all.filter(matches);
      registerCookieSecrets(cookies);
      return cookies;
    });

  /**
   * Sets cookies (`storage.setCookie`, one per cookie), all or nothing: each is checked with
   * core's `checkSessionCookie` first; if Firefox refuses one, or a cookie is not in the store
   * afterwards, the cookies of the batch already stored are removed, the ones they replaced are
   * put back, and the call rejects with `invalid-request` naming the cookies (never their
   * values). A cookie whose `expires` is in the past removes the stored cookie it matches.
   * Values are registered with core's `registerCookieSecrets`.
   *
   * @param cookies - The cookies; host-only ones are set for exactly their domain.
   * @param options - The call's `timeoutMs` (default 10 s) and `signal`.
   * @throws `PrismError` `invalid-request`, `timeout`, `cancelled`.
   *
   * @example
   * ```ts
   * await session.setCookies([{ name: 'sid', value: token, domain: 'localhost', httpOnly: true }]);
   * ```
   */
  readonly setCookies = (cookies: readonly SessionCookie[], options?: CallOptions): Promise<void> =>
    this.gate.run('cookies.set', options, TIMEOUTS.call, async (signal) => {
      if (!Array.isArray(cookies)) {
        throw new PrismError({
          code: 'invalid-request',
          message:
            "setCookies() needs an array of cookies. For example: [{ name: 'sid', value: token, domain: 'localhost' }].",
          retryable: false,
          details: { param: 'cookies' },
        });
      }
      const now = Date.now();
      const params = cookies.map((c, i) => toBidiCookie(c, i, now));
      registerCookieSecrets(cookies);
      if (params.length === 0) return;
      const before = await this.storedCookies(signal);
      const names = params.map((p) => JSON.stringify(p.name.slice(0, 100))).join(', ');
      let set = 0;
      try {
        for (const cookie of params) {
          await this.bidi.send('storage.setCookie', { cookie }, { signal });
          set++;
        }
      } catch (err) {
        if (!(err instanceof BidiError) || err.disconnected) throw err;
        await this.undoCookies(params.slice(0, set), before, signal);
        throw new PrismError({
          code: 'invalid-request',
          message: `The browser refused to set the cookies ${names} (${err.detail}), so none was set. Check each one: no ";", spaces or control characters in the name, value or path, and no more than 4096 bytes in a name and value together.`,
          retryable: false,
          details: { param: 'cookies', errorText: err.detail },
          cause: err,
        });
      }
      const after = await this.storedCookies(signal);
      const missing = params.filter(
        (p) =>
          p.expiry !== 1 &&
          !after.some((a) => sameKey(a, p) && cookieValue(a.value) === p.value.value),
      );
      if (missing.length === 0) return;
      await this.undoCookies(params, before, signal);
      throw new PrismError({
        code: 'invalid-request',
        message: `The browser did not store the cookies ${missing.map((p) => JSON.stringify(p.name.slice(0, 100))).join(', ')}, so none of ${names} was set. Check that each domain can hold cookies (not a public suffix) and that secure cookies are set for an https site or localhost.`,
        retryable: false,
        details: { param: 'cookies', cookies: missing.map((p) => p.name.slice(0, 100)) },
      });
    });

  /**
   * Removes cookies: every one without a filter (`storage.deleteCookies`), else the ones
   * `filter` selects, each by its name, domain and path.
   *
   * @param filter - Which cookies, plus the call's `timeoutMs` (default 10 s) and `signal`.
   * @throws `PrismError` `invalid-request` for an invalid filter, `timeout`, `cancelled`.
   *
   * @example
   * ```ts
   * await session.clearCookies({ domain: 'localhost' });
   * ```
   */
  readonly clearCookies = (filter?: CookieFilter): Promise<void> =>
    this.gate.run('cookies.clear', filter, TIMEOUTS.call, async (signal) => {
      const matches = compileCookieFilter(filter);
      if (matches === undefined) {
        await this.bidi.send('storage.deleteCookies', {}, { signal });
        return;
      }
      const doomed = (await this.storedCookies(signal)).filter((c) => matches(fromBidiCookie(c)));
      for (const cookie of doomed) {
        await this.bidi.send(
          'storage.deleteCookies',
          { filter: { name: cookie.name, domain: cookie.domain, path: cookie.path } },
          { signal },
        );
      }
    });

  readonly close = (_options?: CallOptions): Promise<void> => {
    this.closing ??= (async () => {
      this.gate.close();
      await this.shutdown();
    })();
    return this.closing;
  };

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private notYet(cmd: string): PrismError {
    const what = cmd === 'tree.get' ? 'read the UI tree' : 'tap elements';
    return new PrismError({
      code: 'unsupported',
      message: `The Firefox driver cannot ${what} yet; it navigates, takes screenshots and handles cookies. Use the Chromium driver (platform 'web' without browser: 'firefox') for this test until Firefox support is complete.`,
      cmd,
      details: { feature: cmd, browser: 'firefox' },
    });
  }

  private async storedCookies(signal: AbortSignal): Promise<BidiCookie[]> {
    const { cookies } = await this.bidi.send<{ cookies: BidiCookie[] }>(
      'storage.getCookies',
      {},
      { signal },
    );
    return cookies;
  }

  /** Removes the cookies of a failed batch and puts back the ones they replaced. */
  private async undoCookies(
    params: readonly BidiPartialCookie[],
    before: readonly BidiCookie[],
    signal: AbortSignal,
  ): Promise<void> {
    for (const p of params) {
      await this.bidi
        .send(
          'storage.deleteCookies',
          { filter: { name: p.name, domain: p.domain, path: p.path } },
          { signal },
        )
        .catch(() => undefined);
      const replaced = before.find((b) => sameKey(b, p));
      if (replaced !== undefined) {
        await this.bidi
          .send('storage.setCookie', { cookie: restoredCookie(replaced) }, { signal })
          .catch(() => undefined);
      }
    }
  }

  private async devicePixelRatio(signal: AbortSignal): Promise<number> {
    const answer = await this.bidi.send<{
      type: string;
      result?: { type: string; value?: unknown };
    }>(
      'script.evaluate',
      {
        expression: 'window.devicePixelRatio',
        target: { context: this.context },
        awaitPromise: false,
        resultOwnership: 'none',
      },
      { signal },
    );
    const value = answer.result?.value;
    return answer.type === 'success' && typeof value === 'number' && value > 0 ? value : 1;
  }
}
