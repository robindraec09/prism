import { randomBytes } from 'node:crypto';
import { release, type } from 'node:os';

import {
  PrismError,
  isPrismError,
  type Driver,
  type DriverLaunchOptions,
  type DriverOptionSpec,
  type DriverOptionType,
  type DriverSession,
} from '@prismtest/core';

import { BidiConnection, BidiError } from './bidi/connection.js';
import { WebSocketTransport } from './bidi/transport.js';
import {
  FIREFOX_PATH_ENV,
  findFirefox,
  launchFirefoxProcess,
  type BidiEndpointWatcher,
  type FirefoxPref,
} from './firefox-launcher.js';
import { FirefoxSession } from './firefox-session.js';
import { reportKill } from './driver.js';
import type { BrowserProcess } from './launcher.js';
import { maskUrlsIn } from './mask.js';

/**
 * Firefox-specific launch options, merged with `DriverLaunchOptions` (`headless`, `timeoutMs`,
 * `signal`).
 *
 * @example
 * ```ts
 * import type { FirefoxLaunchOptions } from '@prismtest/web';
 *
 * const opts: FirefoxLaunchOptions = {
 *   executablePath: '/opt/firefox/firefox',
 *   viewport: { width: 1280, height: 720 },
 *   prefs: { 'intl.accept_languages': 'de-DE' },
 * };
 * ```
 */
export interface FirefoxLaunchOptions {
  /**
   * Firefox to launch. Default: `$PRISM_FIREFOX_PATH`, else the first Firefox found in its
   * standard install locations (release, ESR, Developer Edition, Nightly).
   */
  readonly executablePath?: string;
  /** Extra command-line arguments, after Prism's. */
  readonly args?: readonly string[];
  /**
   * Viewport in CSS pixels. Default 1280×720. `null` keeps the browser window's own size
   * (headed runs).
   */
  readonly viewport?: { readonly width: number; readonly height: number } | null;
  /** `devicePixelRatio` to emulate. Default: the browser's own (1 when headless). */
  readonly deviceScaleFactor?: number;
  /** Extra environment variables for the browser process. */
  readonly env?: Readonly<Record<string, string>>;
  /** Firefox preferences (`about:config`) for the temporary profile, over Prism's defaults. */
  readonly prefs?: Readonly<Record<string, FirefoxPref>>;
}

/**
 * The options schema of the Firefox driver (launch.md §9). As for Chromium, the mapped type
 * keeps its keys in step with {@link FirefoxLaunchOptions}.
 */
export const FIREFOX_OPTIONS: {
  readonly [K in keyof Required<FirefoxLaunchOptions>]: DriverOptionType | DriverOptionSpec;
} = {
  executablePath: { type: 'string', example: "executablePath: '/usr/bin/firefox'" },
  args: { type: 'string[]', example: "args: ['--kiosk']" },
  viewport: {
    type: {
      object: {
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
    nullable: true,
    example: 'viewport: { width: 1280, height: 720 }',
  },
  deviceScaleFactor: { type: 'number', example: 'deviceScaleFactor: 2' },
  env: { type: 'string-record', example: "env: { TZ: 'Europe/Berlin' }" },
  prefs: { type: 'any', example: "prefs: { 'intl.accept_languages': 'de-DE' }" },
};

const DEFAULT_VIEWPORT = { width: 1280, height: 720 } as const;
/**
 * Firefox's launch budget. A cold first start on a busy CI runner took 16 to 29 s (Windows and
 * Ubuntu), close to Chromium's 30 s, so Firefox gets 60 s. A timeout names the step it was in.
 */
const LAUNCH_TIMEOUT_MS = 60_000;
/** How long a failed launch waits for the exit of a Firefox that already stopped talking. */
const EXIT_REPORT_WAIT_MS = 1_000;
/** How long `close()` gives Firefox to quit after `browser.close` before it is killed. */
const CLOSE_GRACE_MS = 5_000;

function instanceId(): string {
  // 8 lower-case base32 characters, like agent instance IDs (protocol.md §5.3).
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  return [...randomBytes(8)].map((byte) => alphabet[byte % 32]).join('');
}

function hostOs(): string {
  const names: Record<string, string> = { Darwin: 'macOS', Windows_NT: 'Windows', Linux: 'Linux' };
  return `${names[type()] ?? type()} ${release()}`;
}

function checkPrefs(prefs: unknown): Readonly<Record<string, FirefoxPref>> | undefined {
  if (prefs === undefined) return undefined;
  const ok =
    typeof prefs === 'object' &&
    prefs !== null &&
    !Array.isArray(prefs) &&
    Object.values(prefs).every(
      (v) => typeof v === 'string' || typeof v === 'boolean' || Number.isInteger(v),
    );
  if (!ok) {
    throw new PrismError({
      code: 'invalid-request',
      message:
        "prefs must be an object of Firefox preference names to strings, integers or booleans. For example: prefs: { 'intl.accept_languages': 'de-DE' }.",
      retryable: false,
      details: { param: 'prefs' },
    });
  }
  return prefs as Readonly<Record<string, FirefoxPref>>;
}

/**
 * Creates the Firefox driver: launches a local Firefox with a fresh temporary profile and
 * drives one tab over WebDriver BiDi (WEB-2), spoken directly over Node's built-in `WebSocket`.
 * No geckodriver, Selenium, Playwright or Puppeteer is involved, and nothing is downloaded:
 * Firefox must be installed. `close()` ends every Firefox process it started and removes the
 * profile, with the same checks as the Chromium driver.
 *
 * Part 1 (P1-21): `navigate`, `screenshot`, cookies and `close`. `tree` and `tap` answer
 * `unsupported` until the normalised tree and actions follow.
 *
 * @returns A `Driver` for platform `web`.
 *
 * @example
 * ```ts
 * import { createFirefoxDriver } from '@prismtest/web';
 *
 * const driver = createFirefoxDriver();
 * const session = await driver.launch({ headless: true });
 * await session.navigate?.('https://example.com');
 * const png = await session.screenshot();
 * await session.close();
 * ```
 */
export function createFirefoxDriver(): Driver<FirefoxLaunchOptions> {
  return {
    name: '@prismtest/web',
    platforms: ['web'],
    options: FIREFOX_OPTIONS,
    launch: (options) => launchFirefox(options ?? {}),
  };
}

/**
 * The Firefox driver (WEB-2). See {@link createFirefoxDriver}. Also reached through the `web`
 * platform with `browser: 'firefox'`.
 *
 * @example
 * ```ts
 * import { firefox } from '@prismtest/web';
 *
 * const session = await firefox.launch({ headless: true });
 * await session.navigate?.('data:text/html,<h1>Hello</h1>');
 * console.log(session.info.device.browser); // { name: 'firefox', version: '…' }
 * await session.close();
 * ```
 */
export const firefox: Driver<FirefoxLaunchOptions> = createFirefoxDriver();

async function launchFirefox(
  options: DriverLaunchOptions & FirefoxLaunchOptions,
): Promise<DriverSession> {
  const callerAborted = (): boolean => options.signal?.aborted === true;
  if (callerAborted()) {
    throw new PrismError({ code: 'cancelled', message: 'launch was cancelled before it started.' });
  }
  if (options.app !== undefined) {
    throw new PrismError({
      code: 'invalid-request',
      message:
        'The Firefox driver opens web pages, not apps. Remove `app` and call navigate() with a URL.',
      details: { param: 'app' },
    });
  }
  const prefs = checkPrefs(options.prefs);
  const discovery = findFirefox(options.executablePath);
  if (discovery.path === undefined) {
    throw new PrismError({
      code: 'unsupported',
      message: `No Firefox was found. Install it, or set ${FIREFOX_PATH_ENV} (or the executablePath option) to the Firefox executable. Looked in: ${discovery.searched.join(', ')}`,
      details: { feature: 'browser', browser: 'firefox', searched: discovery.searched },
    });
  }
  const executablePath = discovery.path;
  const headless = options.headless ?? true;
  const viewport = options.viewport === undefined ? DEFAULT_VIEWPORT : options.viewport;
  const timeoutMs = options.timeoutMs ?? LAUNCH_TIMEOUT_MS;

  let browser: BrowserProcess<BidiEndpointWatcher>;
  try {
    browser = await launchFirefoxProcess({
      executablePath,
      headless,
      ...(viewport === null || headless ? {} : { windowSize: viewport }),
      ...(options.args === undefined ? {} : { args: options.args }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(prefs === undefined ? {} : { prefs }),
    });
  } catch (err) {
    throw new PrismError({
      code: 'app-not-running',
      message: `Could not start Firefox at ${executablePath} (${(err as Error).message}). Check that the path is an executable Firefox${discovery.source === 'env' ? ` (it came from ${FIREFOX_PATH_ENV})` : ''}.`,
      details: { executablePath },
      cause: err,
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`timed out after ${timeoutMs} ms`)),
    timeoutMs,
  );
  const onCallerAbort = (): void => controller.abort(new Error('cancelled'));
  if (callerAborted()) onCallerAbort();
  else options.signal?.addEventListener('abort', onCallerAbort, { once: true });
  const { signal } = controller;
  let bidi: BidiConnection | undefined;
  const launchedAt = performance.now();
  let step = 'waiting for Firefox to open its WebDriver BiDi port';

  try {
    const endpoint = await browser.transport.endpoint(signal);
    step = 'connecting to WebDriver BiDi';
    const transport = await WebSocketTransport.connect(`${endpoint}/session`, signal);
    bidi = new BidiConnection(transport);
    const connection = bidi;
    step = 'starting the WebDriver BiDi session';
    const { capabilities } = await connection.send<{
      capabilities: { browserVersion?: string };
    }>('session.new', { capabilities: {} }, { signal });
    const { contexts } = await connection.send<{ contexts: { context: string }[] }>(
      'browsingContext.getTree',
      { maxDepth: 0 },
      { signal },
    );
    step = 'setting up the tab';
    let context = contexts[0]?.context;
    if (context === undefined) {
      ({ context } = await connection.send<{ context: string }>(
        'browsingContext.create',
        { type: 'tab' },
        { signal },
      ));
    }
    await Promise.all([
      // Downloads are not handled yet (WEB-4): refuse them, so a test never writes into the
      // user's Downloads folder (the profile's prefs also keep them inside the profile, for a
      // Firefox without this command). A navigation to a download still succeeds.
      connection
        .send('browser.setDownloadBehavior', { downloadBehavior: { type: 'denied' } }, { signal })
        .catch((err: unknown) => {
          if (!(err instanceof BidiError) || err.disconnected) throw err;
        }),
      viewport === null && options.deviceScaleFactor === undefined
        ? Promise.resolve()
        : connection.send(
            'browsingContext.setViewport',
            {
              context,
              ...(viewport === null ? {} : { viewport }),
              ...(options.deviceScaleFactor === undefined
                ? {}
                : { devicePixelRatio: options.deviceScaleFactor }),
            },
            { signal },
          ),
    ]);
    const screen = await connection.send<{
      type: string;
      result?: { type: string; value?: unknown };
    }>(
      'script.evaluate',
      {
        expression:
          'JSON.stringify([window.innerWidth, window.innerHeight, window.devicePixelRatio])',
        target: { context },
        awaitPromise: false,
        resultOwnership: 'none',
      },
      { signal },
    );
    const [width, height, scale] = JSON.parse(
      typeof screen.result?.value === 'string' ? screen.result.value : '[0,0,1]',
    ) as [number, number, number];
    const id = instanceId();
    const running = browser;
    let shutdown: Promise<void> | undefined;
    return new FirefoxSession({
      bidi: connection,
      context,
      browserProcess: {
        pid: running.pid,
        userDataDir: running.userDataDir,
        exited: running.exited,
      },
      info: {
        id: `${id}.sess-1`,
        platform: 'web',
        device: {
          platform: 'web',
          osVersion: hostOs(),
          model: 'desktop',
          emulator: false,
          screen: {
            width,
            height,
            scale,
            rotation: 0,
            orientation: width >= height ? 'landscape' : 'portrait',
          },
          browser: { name: 'firefox', version: capabilities.browserVersion ?? 'unknown' },
        },
      },
      shutdown: () => {
        shutdown ??= (async () => {
          // Firefox quits when told to; its exit closes the socket.
          await connection
            .send('browser.close', {}, { signal: AbortSignal.timeout(2_000) })
            .catch(() => undefined);
          connection.close();
          reportKill(await running.kill(CLOSE_GRACE_MS));
        })();
        return shutdown;
      },
    });
  } catch (err) {
    if (!signal.aborted && browser.exitStatus() === undefined) {
      // Firefox may have closed its output just before Node reports its exit: give the exit a
      // moment (only on this failure path, and not after a timeout) so the error can say how it
      // ended.
      let wait: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        browser.exited,
        new Promise<void>((resolve) => {
          wait = setTimeout(resolve, EXIT_REPORT_WAIT_MS);
        }),
      ]);
      clearTimeout(wait);
    }
    // Read before the kill, which would otherwise be what it reports.
    const exit = browser.exitStatus();
    bidi?.close();
    browser.transport.close();
    reportKill(await browser.kill(0));
    if (isPrismError(err)) throw err;
    const reason = signal.aborted ? (signal.reason as Error).message : (err as Error).message;
    const cancelled = callerAborted();
    const output = maskUrlsIn(browser.stderrTail());
    throw new PrismError({
      code: cancelled ? 'cancelled' : signal.aborted ? 'timeout' : 'app-not-running',
      message: `Firefox at ${executablePath} started but its WebDriver BiDi connection failed (${reason}, while ${step}, ${String(Math.round(performance.now() - launchedAt))} ms after the start).${
        exit === undefined
          ? ''
          : ` It exited ${exit.signal === null ? `with code ${String(exit.code)}` : `on ${exit.signal}`}.`
      }${output === '' ? '' : ` Browser output:\n${output}`}`,
      details: {
        executablePath,
        step,
        ...(exit === undefined ? {} : { exit }),
      },
      cause: err,
    });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
}
