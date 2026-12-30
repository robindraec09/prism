import {
  PrismError,
  isPrismError,
  type Driver,
  type DriverLaunchOptions,
  type DriverOptionSpec,
  type DriverOptionType,
  type DriverSession,
} from '@prismtest/core';

import { BidiConnection } from './bidi/connection.js';
import { WebSocketTransport } from './bidi/transport.js';
import { hostOs, instanceId, reportKill } from './driver.js';
import {
  FIREFOX_PATH_ENV,
  findFirefox,
  launchFirefoxProcess,
  waitForBidiAddress,
  type FirefoxPref,
} from './firefox-launcher.js';
import { FIREFOX_SANDBOX, FirefoxSession } from './firefox-session.js';
import type { SpawnedBrowser } from './launcher.js';
import { maskUrlsIn } from './mask.js';
import { VIEWPORT_SOURCE } from './page-scripts.js';

/**
 * Firefox-specific launch options, merged with `DriverLaunchOptions` (`headless`, `timeoutMs`,
 * `signal`).
 *
 * @example
 * ```ts
 * import type { FirefoxLaunchOptions } from '@prismtest/web';
 *
 * const opts: FirefoxLaunchOptions = {
 *   executablePath: '/usr/bin/firefox',
 *   viewport: { width: 1280, height: 720 },
 *   prefs: { 'intl.accept_languages': 'de-DE' },
 * };
 * ```
 */
export interface FirefoxLaunchOptions {
  /**
   * Firefox to launch. Default: `$PRISM_FIREFOX_PATH`, else the first of Firefox, Firefox ESR,
   * Developer Edition and Nightly found in their standard install locations.
   */
  readonly executablePath?: string;
  /** Extra command-line flags, added after Prism's (before the initial URL). */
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
  /**
   * Firefox preferences written to the temporary profile's `user.js`, on top of (and
   * overriding) the driver's own (`FIREFOX_PREFS`).
   */
  readonly prefs?: Readonly<Record<string, FirefoxPref>>;
}

/**
 * The options schema of the Firefox driver (launch.md §9). The mapped type keeps its keys in
 * step with {@link FirefoxLaunchOptions}.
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
 * Default launch budget. Twice Chromium's: Firefox's first start on a machine (font cache,
 * startup cache, a new profile) took 20 to 29 s on GitHub's ubuntu runners while other test
 * files were running, against 1 to 5 s for later starts. A timeout says which step it was in.
 */
const LAUNCH_TIMEOUT_MS = 60_000;

/**
 * Creates the Firefox driver (WEB-2): launches a local Firefox with a fresh temporary profile
 * and drives one tab over WebDriver BiDi, on a WebSocket to the port Firefox opens
 * (`--remote-debugging-port=0`), with Node's built-in `WebSocket`. No geckodriver, Selenium,
 * Playwright or Puppeteer is involved, and nothing is downloaded: Firefox must be installed.
 *
 * Part 1 (P1-21): `navigate`, `screenshot`, cookies and `close`. `tree`, `find` and the actions
 * follow (P1-22, P1-23) and answer `unsupported` until then.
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
 * The Firefox driver (WEB-2). See {@link createFirefoxDriver}. Registered as the platform name
 * `firefox`, and chosen with `browser: 'firefox'` on platform `web`.
 *
 * @example
 * ```ts
 * import { firefox } from '@prismtest/web';
 *
 * const session = await firefox.launch({ headless: true });
 * await session.navigate?.('data:text/html,<h1>Hello</h1>');
 * await session.close();
 * ```
 */
export const firefox: Driver<FirefoxLaunchOptions> = createFirefoxDriver();

interface ScriptAnswer {
  readonly type?: string;
  readonly result?: { readonly value?: unknown };
}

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
  if (options.prefs !== undefined) checkPrefs(options.prefs);
  const discovery = findFirefox(options.executablePath);
  if (discovery.path === undefined) {
    throw new PrismError({
      code: 'unsupported',
      message: `No Firefox was found. Install it, or set ${FIREFOX_PATH_ENV} (or the executablePath option) to the Firefox executable. Looked in: ${discovery.searched.join(', ')}`,
      details: { feature: 'browser', searched: discovery.searched },
    });
  }
  const executablePath = discovery.path;
  const headless = options.headless ?? true;
  const viewport = options.viewport === undefined ? DEFAULT_VIEWPORT : options.viewport;
  const timeoutMs = options.timeoutMs ?? LAUNCH_TIMEOUT_MS;

  let browser: SpawnedBrowser;
  try {
    browser = await launchFirefoxProcess({
      executablePath,
      headless,
      ...(viewport === null || headless ? {} : { windowSize: viewport }),
      ...(options.args === undefined ? {} : { args: options.args }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.prefs === undefined ? {} : { prefs: options.prefs }),
    });
  } catch (err) {
    throw new PrismError({
      code: 'app-not-running',
      message: `Could not start Firefox at ${executablePath} (${(err as Error).message}). Check that the path is a Firefox executable${discovery.source === 'env' ? ` (it came from ${FIREFOX_PATH_ENV})` : ''}.`,
      details: { executablePath },
      cause: err,
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`timed out after ${String(timeoutMs)} ms`)),
    timeoutMs,
  );
  const onCallerAbort = (): void => controller.abort(new Error('cancelled'));
  if (callerAborted()) onCallerAbort();
  else options.signal?.addEventListener('abort', onCallerAbort, { once: true });
  const { signal } = controller;
  let bidi: BidiConnection | undefined;
  const launchedAt = performance.now();
  let step = 'starting Firefox';

  try {
    step = 'waiting for Firefox to open its WebDriver BiDi port';
    const address = await waitForBidiAddress(browser, signal);
    step = 'connecting to WebDriver BiDi';
    bidi = new BidiConnection(await WebSocketTransport.connect(`${address}/session`, signal));
    step = 'starting the WebDriver BiDi session';
    const connection = bidi;
    const started = await connection.send<{
      capabilities?: { browserVersion?: string };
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
      // Only this event: the driver turns no network or log events on (like the Chromium
      // driver, which keeps its Network domain off outside navigate).
      connection.send(
        'session.subscribe',
        { events: ['browsingContext.contextDestroyed'] },
        { signal },
      ),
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
    const screen = await connection.send<ScriptAnswer>(
      'script.evaluate',
      {
        expression: `JSON.stringify(${VIEWPORT_SOURCE})`,
        target: { context, sandbox: FIREFOX_SANDBOX },
        awaitPromise: false,
        resultOwnership: 'none',
      },
      { signal },
    );
    if (screen.type !== 'success' || typeof screen.result?.value !== 'string') {
      throw new Error(`could not read the viewport size (${JSON.stringify(screen)})`);
    }
    const { width, height, scale } = JSON.parse(screen.result.value) as {
      width: number;
      height: number;
      scale: number;
    };
    const id = instanceId();
    const spawned = browser;
    let shutdown: Promise<void> | undefined;
    return new FirefoxSession({
      bidi: connection,
      context,
      browserProcess: {
        pid: spawned.pid,
        userDataDir: spawned.userDataDir,
        exited: spawned.exited,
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
          browser: { name: 'firefox', version: started.capabilities?.browserVersion ?? 'unknown' },
        },
      },
      shutdown: () => {
        shutdown ??= (async () => {
          await connection
            .send('browser.close', {}, { signal: AbortSignal.timeout(2_000) })
            .catch(() => undefined);
          connection.close();
          reportKill(await spawned.kill(2_000));
        })();
        return shutdown;
      },
    });
  } catch (err) {
    bidi?.close();
    reportKill(await browser.kill(0));
    if (isPrismError(err)) throw err;
    const reason = signal.aborted ? (signal.reason as Error).message : (err as Error).message;
    const cancelled = callerAborted();
    const output = maskUrlsIn(browser.stderrTail());
    const exit = browser.exitStatus();
    throw new PrismError({
      code: cancelled ? 'cancelled' : signal.aborted ? 'timeout' : 'app-not-running',
      message: `Firefox at ${executablePath} started but its WebDriver BiDi connection failed (${reason}, while ${step}, ${String(Math.round(performance.now() - launchedAt))} ms after the start).${
        exit === undefined
          ? ''
          : ` It exited ${exit.signal === null ? `with code ${String(exit.code)}` : `on ${exit.signal}`} after ${String(Math.round(exit.afterMs))} ms.`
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

/** `prefs` must map names to strings, finite numbers or booleans (what `user.js` holds). */
function checkPrefs(prefs: unknown): void {
  const bad =
    typeof prefs !== 'object' || prefs === null || Array.isArray(prefs)
      ? ['prefs']
      : Object.entries(prefs)
          .filter(
            ([, value]) =>
              typeof value !== 'string' &&
              typeof value !== 'boolean' &&
              !(typeof value === 'number' && Number.isFinite(value)),
          )
          .map(([name]) => `prefs[${JSON.stringify(name)}]`);
  if (bad.length === 0) return;
  throw new PrismError({
    code: 'invalid-request',
    message: `Firefox preferences must map names to strings, finite numbers or booleans; check ${bad.join(', ')}. For example: prefs: { 'intl.accept_languages': 'de-DE' }.`,
    details: { param: bad[0] },
  });
}
