import {
  PrismError,
  compileCookieFilter,
  maskUrl,
  registerCookieSecrets,
  type ActionResult,
  type CallOptions,
  type Capability,
  type CookieFilter,
  type DriverSession,
  type Screenshot,
  type ScreenshotOptions,
  type SessionCookie,
  type SessionInfo,
  type UiSnapshot,
} from '@prismtest/core';

import { BidiError, type BidiConnection } from './bidi/connection.js';
import { CallGate } from './call-gate.js';
import {
  deleteFilter,
  fromBidiCookie,
  restoredBidiCookie,
  sameBidiCookie,
  sameBidiCookieKey,
  storedAsBidi,
  toBidiCookie,
  type BidiCookie,
  type BidiPartialCookie,
} from './firefox-cookies.js';
import { imageSize } from './image.js';
import { VIEWPORT_SOURCE } from './page-scripts.js';
import { urlScheme } from './session.js';

const TIMEOUTS = { call: 10_000, navigate: 30_000 } as const;

/**
 * The BiDi sandbox (an isolated script realm, like Chromium's isolated world) the driver's own
 * scripts run in, so page scripts that replace `JSON` or `window` properties cannot change
 * what the driver reads.
 */
export const FIREFOX_SANDBOX = 'prism';

/** Capabilities of a Firefox session (protocol.md §5.4). Browsers have no implicit waits. */
export const FIREFOX_CAPABILITIES: readonly Capability[] = ['idle.noImplicit'];

/**
 * Schemes Firefox loads itself as a page. `navigate` refuses any other scheme with
 * `invalid-request` before it sends anything (Firefox hands `mailto:` and unknown schemes to
 * the system, and runs `javascript:` URLs in the current page).
 */
const LOADED_SCHEMES: ReadonlySet<string> = new Set([
  'http',
  'https',
  'file',
  'data',
  'about',
  'blob',
  'view-source',
]);

/**
 * Firefox navigation errors (the `unknown error` message, without its `Error: ` prefix) that
 * mean the URL itself is wrong, not the network: a blocked port, a malformed URL or a scheme
 * Firefox does not know.
 */
const BAD_URL_ERRORS = [
  'deniedPortAccess',
  'NS_ERROR_PORT_ACCESS_NOT_ALLOWED',
  'NS_ERROR_MALFORMED_URI',
  'NS_ERROR_UNKNOWN_PROTOCOL',
];

/**
 * What a failed `browsingContext.navigate` means for `navigate` (protocol.md §6.3).
 *
 * - `stays`: Firefox cancelled the load because the response leaves the page in place, a
 *   204/205 status (`NS_BINDING_ABORTED`); `navigate` succeeds. Downloads succeed in Firefox
 *   itself. Unlike Chromium's driver, a load aborted for another reason cannot be told apart
 *   (BiDi gives no response status without network events), so it counts as `stays` too.
 * - `invalid-request`: the browser rejected the URL (`invalid argument`, a blocked port, a
 *   malformed URL, a scheme it does not handle).
 * - `navigation-failed`: a network or load failure (DNS, refused or reset connection, TLS, a
 *   missing file, another navigation that interrupted this one).
 * - `crashed`: the connection closed; the call gate reports `app-crashed`.
 *
 * @param err - What `browsingContext.navigate` rejected with.
 * @returns The outcome and the browser's error text (without the `Error: ` prefix).
 *
 * @example
 * ```ts
 * import { BidiError } from './bidi/connection.js'; // internal module
 *
 * firefoxNavigationOutcome(new BidiError('browsingContext.navigate', 'unknown error', 'Error: NS_ERROR_CONNECTION_REFUSED'));
 * // { outcome: 'navigation-failed', errorText: 'NS_ERROR_CONNECTION_REFUSED' }
 * ```
 */
export function firefoxNavigationOutcome(err: unknown): {
  readonly outcome: 'stays' | 'invalid-request' | 'navigation-failed' | 'crashed';
  readonly errorText: string;
} {
  if (!(err instanceof BidiError)) {
    return {
      outcome: 'navigation-failed',
      errorText: err instanceof Error ? err.message : String(err),
    };
  }
  if (err.closed) return { outcome: 'crashed', errorText: err.detail };
  const errorText = err.detail.replace(/^Error: /, '');
  if (err.error === 'invalid argument' || err.error === 'unsupported operation') {
    return { outcome: 'invalid-request', errorText };
  }
  if (errorText === 'NS_BINDING_ABORTED') return { outcome: 'stays', errorText };
  if (BAD_URL_ERRORS.some((text) => errorText.startsWith(text))) {
    return { outcome: 'invalid-request', errorText };
  }
  return { outcome: 'navigation-failed', errorText };
}

/**
 * What the Firefox launcher hands to {@link FirefoxSession}.
 *
 * @example
 * ```ts
 * import type { FirefoxSessionInit } from './firefox-session.js'; // internal module
 *
 * declare const init: FirefoxSessionInit;
 * init.context; // the BiDi browsing context of the tab under test
 * ```
 */
export interface FirefoxSessionInit {
  readonly bidi: BidiConnection;
  /** The top-level browsing context (tab) the session drives. */
  readonly context: string;
  readonly info: SessionInfo;
  /** Ends the browser (`browser.close`, then the process tree) and removes its profile. */
  readonly shutdown: () => Promise<void>;
  readonly browserProcess?: FirefoxSession['browserProcess'];
}

interface ScriptResult {
  readonly type: 'success' | 'exception';
  readonly result?: { readonly type: string; readonly value?: unknown };
  readonly exceptionDetails?: { readonly text?: string };
}

/**
 * One Firefox tab driven over WebDriver BiDi (WEB-2). Part 1 (P1-21) implements `navigate`,
 * `screenshot`, the cookie members and `close`; `tree` and `tap` answer `unsupported` until
 * parts 2 and 3 (P1-22, P1-23). Calls are serialised and bounded like the Chromium session's
 * (driver-interface.md §3).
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
  readonly capabilities: ReadonlySet<Capability> = new Set(FIREFOX_CAPABILITIES);
  /**
   * The browser process this session launched (not part of `DriverSession`): its PID and
   * temporary profile directory, both gone after `close()`, and a promise that has settled by
   * the time `close()` resolves.
   */
  readonly browserProcess:
    | {
        readonly pid: number | undefined;
        readonly userDataDir: string;
        /** Resolves once Node has seen the browser process exit; settled after `close()`. */
        readonly exited: Promise<void>;
      }
    | undefined;
  private readonly bidi: BidiConnection;
  private readonly context: string;
  private readonly gate = new CallGate();
  private readonly shutdown: () => Promise<void>;
  private closing: Promise<void> | undefined;

  /** @param init - Connection, browsing context and session details from the launcher. */
  constructor(init: FirefoxSessionInit) {
    this.bidi = init.bidi;
    this.context = init.context;
    this.info = init.info;
    this.shutdown = init.shutdown;
    this.browserProcess = init.browserProcess;
    const crashed = (what: string): PrismError =>
      new PrismError({
        code: 'app-crashed',
        message: `The browser ${what}. Launch a new session; the browser's log may say why.`,
      });
    init.bidi.onClose(() => this.gate.fail(crashed('closed its WebDriver BiDi connection')));
    init.bidi.on('browsingContext.contextDestroyed', (params) => {
      if (params['context'] === this.context) this.gate.fail(crashed('tab was closed'));
    });
  }

  // -------------------------------------------------------------------------
  // DriverSession
  // -------------------------------------------------------------------------

  /**
   * Not yet: the Firefox tree arrives with P1-22.
   *
   * @throws `PrismError` `unsupported`.
   */
  readonly tree = (options?: CallOptions): Promise<UiSnapshot> =>
    this.gate.run('tree.get', options, TIMEOUTS.call, () =>
      Promise.reject(notYet('tree()', 'P1-22')),
    );

  /**
   * Not yet: Firefox input actions arrive with P1-23.
   *
   * @throws `PrismError` `unsupported`.
   */
  readonly tap = (_target: unknown, options?: CallOptions): Promise<ActionResult> =>
    this.gate.run('action.tap', options, TIMEOUTS.call, () =>
      Promise.reject(notYet('tap()', 'P1-23')),
    );

  /**
   * Opens a URL in the tab over `browsingContext.navigate` and waits for its `load` event
   * (`wait: 'complete'`). A same-document navigation (a fragment) and a download resolve at
   * once; so does a 204/205 response, which leaves the page in place (see
   * {@link firefoxNavigationOutcome} for what else Firefox reports that way). When the call
   * times out or is cancelled mid-load, the load is stopped (`window.stop()`), so it cannot
   * replace the page under a later call.
   *
   * @param url - An absolute http, https, file, data or about URL.
   * @param options - The call's `timeoutMs` (default 30 s) and `signal`.
   * @throws `PrismError` `invalid-request`, `navigation-failed`, `timeout` or `cancelled`; URLs
   *   in messages and details are masked (protocol.md §11 rule 9).
   *
   * @example
   * ```ts
   * await session.navigate('http://localhost:3000/cart', { timeoutMs: 10_000 });
   * ```
   */
  readonly navigate = (url: string, options?: CallOptions): Promise<void> =>
    this.gate.run('navigate', options, TIMEOUTS.navigate, async (signal) => {
      const masked = maskUrl(url);
      const scheme = urlScheme(url);
      if (scheme !== undefined && !LOADED_SCHEMES.has(scheme)) {
        throw new PrismError({
          code: 'invalid-request',
          message: `Cannot open ${JSON.stringify(masked)}: the scheme "${scheme}:" is not one a browser page loads. Use an absolute http, https, file, data or about URL (for example http://localhost:3000/ rather than localhost:3000/).`,
          details: { url: masked, scheme },
        });
      }
      let navigating = true;
      try {
        await this.bidi.send(
          'browsingContext.navigate',
          { context: this.context, url, wait: 'complete' },
          { signal },
        );
        navigating = false;
      } catch (err) {
        if (signal.aborted) throw err;
        navigating = false;
        const { outcome, errorText } = firefoxNavigationOutcome(err);
        if (outcome === 'crashed') throw err;
        if (outcome === 'stays') return;
        if (outcome === 'invalid-request') {
          throw new PrismError({
            code: 'invalid-request',
            message: `Cannot open ${JSON.stringify(masked)}: ${errorText}. Check the URL and its scheme; the browser opens http, https, file, data and about URLs on unblocked ports.`,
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
      } finally {
        if (navigating) {
          // Timed out or cancelled mid-load: stop it, without waiting for the answer.
          void this.bidi
            .send('script.evaluate', {
              expression: 'window.stop()',
              target: { context: this.context },
              awaitPromise: false,
            })
            .catch(() => undefined);
        }
      }
    });

  /**
   * Captures the viewport over `browsingContext.captureScreenshot`, or a region of it
   * (`clip`, viewport coordinates in CSS pixels). The image has device pixels:
   * `scale` is the page's `devicePixelRatio`.
   *
   * @param options - `format` (`png` default, or `jpeg` with `quality` 0–100), `region`, and
   *   the call's `timeoutMs` (default 10 s) and `signal`.
   * @returns The decoded image.
   * @throws `PrismError` `invalid-request` for an empty region, `timeout`, `cancelled`.
   *
   * @example
   * ```ts
   * const shot = await session.screenshot({ region: { x: 0, y: 0, width: 200, height: 100 } });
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
        params['clip'] = { type: 'box', ...region };
      }
      const viewport = await this.evaluateJson<{ scale: number }>(VIEWPORT_SOURCE, signal);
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
        scale: viewport.scale,
        rotation: 0,
        ...(region === undefined ? {} : { region }),
        capturedAt: new Date().toISOString(),
        data: bytes,
      };
    });

  /**
   * Reads the browser's cookies over BiDi `storage.getCookies` (the default user context, so
   * cookies of every site the session visited), filtered by `filter` (core's
   * `compileCookieFilter`). Values are registered with core's `registerCookieSecrets`, as in
   * the Chromium driver. Partitioned cookies are left out.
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
   * Sets cookies over BiDi `storage.setCookie`, all or nothing. Each cookie is first checked
   * with core's `checkSessionCookie`, so a cookie a browser would drop is refused before
   * anything is sent. BiDi sets one cookie per command, so the call sets them in order; when
   * Firefox refuses one (`unable to set cookie`), or a cookie is missing when the store is read
   * back afterwards, the cookies of the batch that were stored are removed, the ones they
   * replaced are put back, and the call rejects with `invalid-request` naming the cookies
   * (never their values). A cookie whose `expires` is in the past removes the stored cookie it
   * matches (name, domain, path) and is not stored. A domain cookie for an IP address or a
   * single-label host such as `localhost` is stored host-only, as Chrome does. A `timeout` or
   * `cancelled` mid-call can leave part of the batch stored.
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
      const batch = cookies.map((c, i) => toBidiCookie(c, i, now));
      registerCookieSecrets(cookies);
      if (batch.length === 0) return;
      const before = await this.storedCookies(signal);
      for (const { cookie, expired } of batch) {
        try {
          if (expired) {
            await this.bidi.send(
              'storage.deleteCookies',
              { filter: deleteFilter(cookie) },
              { signal },
            );
          } else {
            await this.bidi.send('storage.setCookie', { cookie }, { signal });
          }
        } catch (err) {
          if (!(err instanceof BidiError) || err.closed || err.error !== 'unable to set cookie') {
            throw err;
          }
          await this.undoCookies(batch, before, signal);
          throw new PrismError({
            code: 'invalid-request',
            message: `The browser refused to set the cookie ${JSON.stringify(cookie.name.slice(0, 100))} (${err.detail}), so none of the ${String(batch.length)} cookies was set. Check it: no ";", spaces or control characters in the name, value or path, and no more than 4096 bytes in a name and value together.`,
            retryable: false,
            details: { param: 'cookies', cookie: cookie.name.slice(0, 100), errorText: err.detail },
            cause: err,
          });
        }
      }
      const after = await this.storedCookies(signal);
      // Only the last cookie of a name, domain and path counts: an earlier one was replaced.
      const missing = batch.filter(
        ({ cookie, expired }, i) =>
          !expired &&
          !batch.slice(i + 1).some((later) => sameBidiCookieKey(later.cookie, cookie)) &&
          !after.some((stored) => storedAsBidi(stored, cookie)),
      );
      if (missing.length > 0) {
        await this.undoCookies(batch, before, signal);
        const names = missing.map(({ cookie }) => JSON.stringify(cookie.name.slice(0, 100)));
        throw new PrismError({
          code: 'invalid-request',
          message: `The browser did not store the cookies ${names.join(', ')}, so none of the ${String(batch.length)} cookies was set. Check their domain (it must be the site's host or a parent of it, never a public suffix), path and flags.`,
          retryable: false,
          details: {
            param: 'cookies',
            cookies: missing.map(({ cookie }) => cookie.name.slice(0, 100)),
          },
        });
      }
    });

  /**
   * Removes cookies: every one (`storage.deleteCookies` without a filter) without a filter,
   * else the ones `filter` selects, each by its name, domain and path. A filtered clear then
   * reads the store back; a selected cookie still there unchanged is deleted once more, and if
   * it survives that too the call rejects with `internal` naming it (never its value).
   *
   * @param filter - Which cookies, plus the call's `timeoutMs` (default 10 s) and `signal`.
   * @throws `PrismError` `invalid-request` for an invalid filter, `internal` when a selected
   * cookie could not be removed, `timeout`, `cancelled`.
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
      let doomed = (await this.storedCookies(signal)).filter((c) => matches(fromBidiCookie(c)));
      for (let attempt = 0; doomed.length > 0; attempt++) {
        if (attempt === 2) {
          const which = doomed
            .slice(0, 5)
            .map((c) => `${JSON.stringify(c.name.slice(0, 100))} (${c.domain}${c.path})`)
            .join(', ');
          const more = doomed.length > 5 ? ` and ${String(doomed.length - 5)} more` : '';
          throw new PrismError({
            code: 'internal',
            message: `clearCookies() could not remove the cookies ${which}${more}: the browser kept them after two attempts. Other selected cookies were removed. Use clearCookies() without a filter to remove every cookie.`,
            retryable: false,
            details: { cookies: doomed.map((c) => c.name.slice(0, 100)) },
          });
        }
        const targets = doomed;
        for (const cookie of targets) {
          await this.bidi.send(
            'storage.deleteCookies',
            { filter: deleteFilter(cookie) },
            { signal },
          );
        }
        const after = await this.storedCookies(signal);
        doomed = targets.filter((c) => after.some((a) => sameBidiCookie(a, c)));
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

  private async storedCookies(signal: AbortSignal): Promise<BidiCookie[]> {
    const { cookies } = await this.bidi.send<{ cookies?: BidiCookie[] }>(
      'storage.getCookies',
      {},
      { signal },
    );
    return cookies ?? [];
  }

  /**
   * Undoes a `setCookies` batch: removes the stored cookies with a name, domain and path of the
   * batch that were not in the store before, and puts back the cookies of the store before
   * that are now missing or changed among those keys.
   */
  private async undoCookies(
    batch: readonly { readonly cookie: BidiPartialCookie }[],
    before: readonly BidiCookie[],
    signal: AbortSignal,
  ): Promise<void> {
    const now = await this.storedCookies(signal);
    const touched = (c: BidiCookie): boolean =>
      batch.some(({ cookie }) => sameBidiCookieKey(cookie, c));
    for (const stored of now.filter(touched)) {
      if (before.some((old) => sameBidiCookie(old, stored))) continue;
      await this.bidi.send('storage.deleteCookies', { filter: deleteFilter(stored) }, { signal });
    }
    for (const old of before.filter(touched)) {
      if (now.some((stored) => sameBidiCookie(stored, old))) continue;
      await this.bidi.send('storage.setCookie', { cookie: restoredBidiCookie(old) }, { signal });
    }
  }

  /** Evaluates `expression` in the driver's sandbox and returns its value, through JSON. */
  private async evaluateJson<T>(expression: string, signal: AbortSignal): Promise<T> {
    const answer = await this.bidi.send<ScriptResult>(
      'script.evaluate',
      {
        expression: `JSON.stringify(${expression})`,
        target: { context: this.context, sandbox: FIREFOX_SANDBOX },
        awaitPromise: false,
        resultOwnership: 'none',
      },
      { signal },
    );
    if (answer.type !== 'success' || typeof answer.result?.value !== 'string') {
      throw new Error(
        `a driver script failed in the page: ${answer.exceptionDetails?.text ?? JSON.stringify(answer.result)}`,
      );
    }
    return JSON.parse(answer.result.value) as T;
  }
}

function notYet(what: string, task: string): PrismError {
  return new PrismError({
    code: 'unsupported',
    message: `${what} is not available in the Firefox driver yet (it arrives with ${task}). Use the Chromium driver for it meanwhile.`,
    details: { feature: what.replace('()', ''), driver: '@prismtest/web firefox' },
  });
}
