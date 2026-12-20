import type { ActionResult, CallOptions, TypeResult } from '../driver/actions.js';
import {
  checkSessionCookie,
  registerCookieSecrets,
  type SessionCookie,
} from '../driver/cookies.js';
import type { DriverSession, SessionInfo } from '../driver/driver.js';
import { PrismError } from '../driver/errors.js';
import type { Locator } from '../driver/locator.js';
import type { Screenshot, ScreenshotOptions } from '../driver/screenshot.js';
import type { Platform } from '../driver/tree.js';
import { maskUrl } from '../mask-url.js';
import { act, type AutoWaitOptions } from '../wait/act.js';
import { maskBaseUrl } from './options.js';
import type { BoundLocator } from '../wait/expect.js';

/**
 * Options of `app.type()` and `app.fill()`: the auto-wait options plus
 * `secret`, which masks the text as `***` in errors and reports. Password
 * fields are masked anyway; pass `secret: true` for PINs and tokens, and
 * always when typing into the focused element.
 *
 * @example
 * ```ts
 * import type { TypeTextOptions } from '@prismtest/core';
 *
 * const opts: TypeTextOptions = { secret: true, timeoutMs: 3_000 };
 * ```
 */
export interface TypeTextOptions extends AutoWaitOptions {
  readonly secret?: boolean;
}

/**
 * Options of `app.longPress()`: the auto-wait options plus how long to hold
 * (default 800 ms).
 *
 * @example
 * ```ts
 * import type { LongPressActionOptions } from '@prismtest/core';
 *
 * const opts: LongPressActionOptions = { durationMs: 1_500 };
 * ```
 */
export interface LongPressActionOptions extends AutoWaitOptions {
  readonly durationMs?: number;
}

/**
 * An auth session to sign an app in with: `api.session` from `@prismtest/api`
 * (an `ApiSession`), or anything else that holds cookies as plain data.
 *
 * @example
 * ```ts
 * import type { SignInSession } from '@prismtest/core';
 *
 * const session: SignInSession = { cookies: [{ name: 'sid', value: 'abc', domain: 'localhost' }] };
 * ```
 */
export interface SignInSession {
  readonly cookies: readonly SessionCookie[];
}

/**
 * Options of `app.signInWith()`. `timeoutMs` and `signal` apply to each
 * driver call (setting the cookies, then the navigation).
 *
 * @example
 * ```ts
 * import type { SignInOptions } from '@prismtest/core';
 *
 * const opts: SignInOptions = { navigate: '/orders' };
 * const stayPut: SignInOptions = { navigate: false };
 * ```
 */
export interface SignInOptions extends CallOptions {
  /**
   * Page to open once the cookies are set, so it loads signed in: an
   * absolute URL, or one relative to `baseUrl`. Default: `baseUrl` when one is
   * set, else nothing is opened. `false` opens nothing (navigate yourself).
   */
  readonly navigate?: string | false;
}

/**
 * A launched browser page, app or device: what `launch()` returns and what
 * the `app` test fixture provides (CORE-1). Every action waits for its
 * element to be visible, enabled, on screen, unobscured and stable before it
 * acts (CORE-5), like `act()`; `find()` returns a locator bound to this app,
 * for the retrying `expect()` (CORE-6).
 *
 * `timeoutMs` of an action is its auto-wait budget (default
 * `actionTimeoutMs`, 10 s). `signal` defaults to the one given to `launch()`;
 * in a test, that is the test's own, so actions stop when the test times out.
 *
 * @example
 * ```ts
 * import { by, expect, test } from 'prismtest';
 *
 * test('signs in', async ({ app }) => {
 *   await app.navigate('/login');
 *   await app.fill(by.label('Email'), 'ada@example.com');
 *   await app.fill(by.label('Password'), 's3cret-pass');
 *   await app.tap(by.role('button', { name: 'Sign in' }));
 *   await expect(app.find(by.text('Welcome, Ada'))).toBeVisible();
 * });
 * ```
 */
export interface App {
  /** The driver session, for plugin authors and driver features the app does not wrap yet. */
  readonly session: DriverSession;
  /** Session and device details, for example `info.device.browser?.version`. */
  readonly info: SessionInfo;
  /** `web`, `android`, `ios`, … */
  readonly platform: Platform;

  /**
   * Binds a locator to this app, for `expect()`. Finds nothing by itself:
   * each matcher resolves the locator again while it retries.
   *
   * @example
   * ```ts
   * await expect(app.find(by.text('Order placed'))).toBeVisible();
   * ```
   */
  find(locator: Locator): BoundLocator;

  /**
   * Taps (clicks, on web) an element after auto-wait.
   *
   * @example
   * ```ts
   * await app.tap(by.role('button', { name: 'Pay' }));
   * ```
   */
  tap(locator: Locator, options?: AutoWaitOptions): Promise<ActionResult>;

  /**
   * Double-taps (double-clicks) an element after auto-wait.
   *
   * @example
   * ```ts
   * await app.doubleTap(by.testId('photo'));
   * ```
   */
  doubleTap(locator: Locator, options?: AutoWaitOptions): Promise<ActionResult>;

  /**
   * Presses and holds an element after auto-wait.
   *
   * @example
   * ```ts
   * await app.longPress(by.text('Order #1041'), { durationMs: 1_000 });
   * ```
   */
  longPress(locator: Locator, options?: LongPressActionOptions): Promise<ActionResult>;

  /**
   * Moves the pointer over an element (web only).
   *
   * @example
   * ```ts
   * await app.hover(by.role('menuitem', { name: 'Account' }));
   * ```
   */
  hover(locator: Locator, options?: AutoWaitOptions): Promise<ActionResult>;

  /**
   * Types text, appending to what the field holds: into the located field,
   * or into the focused element when only the text is given.
   *
   * @example
   * ```ts
   * await app.type(by.label('Search'), 'shoes');
   * await app.type('1234', { secret: true }); // into the focused PIN field
   * ```
   */
  type(locator: Locator, text: string, options?: TypeTextOptions): Promise<TypeResult>;
  type(text: string, options?: TypeTextOptions): Promise<TypeResult>;

  /**
   * Replaces the text of a field (`type` with mode `replace`).
   *
   * @example
   * ```ts
   * await app.fill(by.label('Email'), 'ada@example.com');
   * ```
   */
  fill(locator: Locator, text: string, options?: TypeTextOptions): Promise<TypeResult>;

  /**
   * Clears a text field.
   *
   * @example
   * ```ts
   * await app.clear(by.label('Search'));
   * ```
   */
  clear(locator: Locator, options?: AutoWaitOptions): Promise<ActionResult>;

  /**
   * Sets a slider, spin button or picker: a number for ranges, a string for
   * picker values.
   *
   * @example
   * ```ts
   * await app.setValue(by.role('slider', { name: 'Volume' }), 0.5);
   * ```
   */
  setValue(
    locator: Locator,
    value: number | string,
    options?: AutoWaitOptions,
  ): Promise<ActionResult>;

  /**
   * Opens a URL (web). A relative URL is resolved against `baseUrl`.
   * Rejects with `unsupported` on platforms without navigation, and with
   * `navigation-failed` when the page cannot be loaded.
   *
   * @example
   * ```ts
   * await app.navigate('https://example.com/login');
   * await app.navigate('/cart'); // with baseUrl: 'http://localhost:3000'
   * ```
   */
  navigate(url: string, options?: CallOptions): Promise<void>;

  /**
   * Signs the app in with an API session (API-8): sets its cookies in the
   * browser, then opens `options.navigate`, by default `baseUrl`, so the
   * page loads signed in. `options.timeoutMs` and `signal` apply to each
   * driver call separately (setting the cookies, then the navigation), not
   * to the two together.
   *
   * Rejects with `invalid-request` for a session without cookies (an API
   * that signs in with a bearer token has no cookie session to share) and
   * when a cookie cannot be stored as given (`SameSite=None` or a
   * `__Secure-`/`__Host-` name without `secure`, for example); then no
   * cookie of the session is set. Errors never show cookie values, and every
   * value is registered with core's `registerCookieSecrets`, so a later
   * failure or report shows it as `***` whatever its length: values that are
   * plausibly secrets (16 characters or more, or 8 or more under a
   * secret-looking name such as `sid` or `session`) anywhere, shorter ones
   * where they follow their name (`consent=***`). Rejects with `unsupported`, before setting
   * anything, when the driver cannot set cookies (native apps, until WebView
   * cookies are supported) or when `navigate` is a URL and the driver cannot
   * navigate.
   *
   * @example
   * ```ts
   * test('order shows in the app', async ({ api, app }) => {
   *   await api.post('/login', { form: { user: 'ada', password: process.env.PASSWORD } });
   *   const order = await api.post('/orders', { json: { sku: 'TSHIRT-M', qty: 2 } }).json<{ id: string }>();
   *   await app.signInWith(api.session, { navigate: '/orders' });
   *   await expect(app.find(by.text(order.id))).toBeVisible();
   * });
   * ```
   */
  signInWith(
    session: SignInSession | readonly SessionCookie[],
    options?: SignInOptions,
  ): Promise<void>;

  /**
   * Captures the screen (native) or the viewport (web), PNG by default.
   *
   * @example
   * ```ts
   * const shot = await app.screenshot();
   * await writeFile('home.png', shot.data);
   * ```
   */
  screenshot(options?: ScreenshotOptions): Promise<Screenshot>;

  /**
   * Ends the session and releases the browser or device. Safe to call twice.
   * The `app` fixture calls it after each test.
   *
   * @example
   * ```ts
   * await app.close();
   * ```
   */
  close(): Promise<void>;
}

/** What {@link createApp} needs besides the session. */
export interface AppSettings {
  readonly baseUrl?: string;
  /** Default `signal` of every action. */
  readonly signal?: AbortSignal;
}

function withSignal<O extends AutoWaitOptions>(
  options: O | undefined,
  signal: AbortSignal | undefined,
): O {
  if (signal === undefined || options?.signal !== undefined) return options ?? ({} as O);
  return { ...options, signal } as O;
}

function autoWait(options: AutoWaitOptions): AutoWaitOptions {
  return {
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
}

function resolveUrl(url: string, baseUrl: string | undefined): string {
  if (typeof url !== 'string' || url === '') {
    throw new PrismError({
      code: 'invalid-request',
      message: `navigate() needs a URL, but got ${JSON.stringify(url)}. For example: app.navigate('https://example.com').`,
      retryable: false,
      details: { param: 'url' },
    });
  }
  if (URL.canParse(url)) return url;
  if (baseUrl === undefined) {
    throw new PrismError({
      code: 'invalid-request',
      message: `navigate("${maskUrl(url)}") got a relative URL, but no baseUrl is set. Pass an absolute URL, or set baseUrl in launch() or in use of prism.config.ts, for example baseUrl: 'http://localhost:3000'.`,
      retryable: false,
      details: { param: 'url' },
    });
  }
  try {
    return new URL(url, baseUrl).href;
  } catch (error) {
    // launch() checks baseUrl; createApp() callers may pass any string.
    throw new PrismError({
      code: 'invalid-request',
      message: `navigate("${maskUrl(url)}") could not resolve the URL against baseUrl "${maskBaseUrl(baseUrl)}", which is not an absolute URL. Set baseUrl to an absolute http:, https: or file: URL, for example baseUrl: 'http://localhost:3000', or pass an absolute URL to navigate().`,
      retryable: false,
      details: { param: 'baseUrl' },
      cause: error,
    });
  }
}

/**
 * Wraps a driver session as an {@link App}. `launch()` uses it; plugin
 * authors can use it for sessions they start themselves.
 *
 * @param session - A started driver session.
 * @param settings - `baseUrl` for `navigate`, and the default `signal` of actions.
 * @returns The app.
 *
 * @example
 * ```ts
 * import { createApp, type DriverSession } from '@prismtest/core';
 *
 * declare const session: DriverSession;
 * const app = createApp(session, { baseUrl: 'http://localhost:3000' });
 * await app.navigate('/');
 * ```
 */
export function createApp(session: DriverSession, settings: AppSettings = {}): App {
  const { baseUrl, signal } = settings;
  const opts = <O extends AutoWaitOptions>(o: O | undefined): O => withSignal(o, signal);

  function type(
    first: Locator | string,
    second?: string | TypeTextOptions,
    third?: TypeTextOptions,
  ): Promise<TypeResult> {
    if (typeof first === 'string') {
      const o = opts(second as TypeTextOptions | undefined);
      return act(
        session,
        undefined,
        { kind: 'type', text: first, ...(o.secret === undefined ? {} : { secret: o.secret }) },
        autoWait(o),
      );
    }
    const o = opts(third);
    return act(
      session,
      first,
      {
        kind: 'type',
        text: second as string,
        ...(o.secret === undefined ? {} : { secret: o.secret }),
      },
      autoWait(o),
    );
  }

  async function navigate(url: string, o?: CallOptions): Promise<void> {
    const target = resolveUrl(url, baseUrl);
    if (session.navigate === undefined) {
      throw new PrismError({
        code: 'unsupported',
        message: `navigate() opens web pages, but this session runs on ${session.info.platform}, whose driver cannot navigate. Use it with platform: 'web', or open a screen of the app with taps.`,
        retryable: false,
        details: { feature: 'navigate', platform: session.info.platform },
      });
    }
    await session.navigate(target, withSignal(o, signal));
  }

  return {
    session,
    info: session.info,
    platform: session.info.platform,
    find: (locator) => ({ session, locator }),
    tap: (locator, o) => act(session, locator, { kind: 'tap' }, autoWait(opts(o))),
    doubleTap: (locator, o) => act(session, locator, { kind: 'doubleTap' }, autoWait(opts(o))),
    hover: (locator, o) => act(session, locator, { kind: 'hover' }, autoWait(opts(o))),
    longPress: (locator, o) => {
      const all = opts(o);
      return act(
        session,
        locator,
        {
          kind: 'longPress',
          ...(all.durationMs === undefined ? {} : { durationMs: all.durationMs }),
        },
        autoWait(all),
      );
    },
    type: type as App['type'],
    fill: (locator, text, o) => {
      const all = opts(o);
      return act(
        session,
        locator,
        {
          kind: 'type',
          text,
          mode: 'replace',
          ...(all.secret === undefined ? {} : { secret: all.secret }),
        },
        autoWait(all),
      );
    },
    clear: (locator, o) => act(session, locator, { kind: 'clear' }, autoWait(opts(o))),
    setValue: (locator, value, o) =>
      act(session, locator, { kind: 'setValue', value }, autoWait(opts(o))),
    navigate,
    signInWith: async (from, o) => {
      const cookies: unknown = Array.isArray(from)
        ? from
        : (from as SignInSession | undefined)?.cookies;
      if (!Array.isArray(cookies)) {
        throw new PrismError({
          code: 'invalid-request',
          message:
            'signInWith() needs an API session, for example app.signInWith(api.session), or an array of cookies.',
          retryable: false,
          details: { param: 'session' },
        });
      }
      if (cookies.length === 0) {
        throw new PrismError({
          code: 'invalid-request',
          message:
            'signInWith() got a session with no cookies, so there is nothing to sign the app in with. Check that the login request succeeded and that the api client keeps cookies (use.api.cookies is not false). An API that signs in with a bearer token has no cookie session to share: sign the app in through its UI, or set the cookie your web app expects.',
          retryable: false,
          details: { param: 'session' },
        });
      }
      const navigateOption: unknown = o?.navigate;
      if (
        navigateOption !== undefined &&
        navigateOption !== false &&
        typeof navigateOption !== 'string'
      ) {
        throw new PrismError({
          code: 'invalid-request',
          message: `signInWith() navigate must be a URL or path to open, or false to open nothing, but got ${typeof navigateOption === 'number' || typeof navigateOption === 'boolean' ? String(navigateOption) : navigateOption === null ? 'null' : `a value of type ${typeof navigateOption}`}. For example: app.signInWith(api.session, { navigate: '/account' }).`,
          retryable: false,
          details: { param: 'navigate' },
        });
      }
      // Checked here too, so errors name signInWith() and nothing is set for a bad cookie.
      (cookies as unknown[]).forEach((c, i) => {
        checkSessionCookie(c, i, 'signInWith');
      });
      registerCookieSecrets(cookies as readonly SessionCookie[]);
      if (session.setCookies === undefined) {
        throw new PrismError({
          code: 'unsupported',
          message: `signInWith() sets cookies in the browser, but this session runs on ${session.info.platform}, whose driver cannot set cookies. Use it with platform: 'web', or sign in through the app's UI.`,
          retryable: false,
          details: { feature: 'setCookies', platform: session.info.platform },
        });
      }
      // The default page needs a driver that navigates; an explicit one fails before any cookie is set.
      const next = o?.navigate ?? (session.navigate === undefined ? undefined : baseUrl);
      if (typeof next === 'string' && session.navigate === undefined) {
        throw new PrismError({
          code: 'unsupported',
          message: `signInWith() was asked to open ${JSON.stringify(maskUrl(next.slice(0, 200)))}, but this session runs on ${session.info.platform}, whose driver cannot navigate. Pass navigate: false and open the screen yourself.`,
          retryable: false,
          details: { feature: 'navigate', platform: session.info.platform },
        });
      }
      if (typeof next === 'string') resolveUrl(next, baseUrl); // a bad URL also fails first
      const call: CallOptions = withSignal(
        {
          ...(o?.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
          ...(o?.signal === undefined ? {} : { signal: o.signal }),
        },
        signal,
      );
      await session.setCookies(cookies as readonly SessionCookie[], call);
      if (typeof next === 'string') await navigate(next, call);
    },
    screenshot: (o) => session.screenshot(withSignal(o, signal)),
    close: () => session.close(),
  };
}
