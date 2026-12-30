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

import { CdpConnection } from './cdp/connection.js';
import { installClosedRootCheck } from './closed-roots.js';
import {
  CHROMIUM_CHANNEL_NAMES,
  CHROMIUM_CHANNELS,
  CHROMIUM_PATH_ENV,
  findChromium,
  launchBrowserProcess,
  type ChromiumChannel,
  type BrowserProcess,
  type KillOutcome,
} from './launcher.js';
import { maskUrlsIn } from './mask.js';
import { VIEWPORT_SOURCE } from './page-scripts.js';
import { ChromiumSession, ISOLATED_WORLD } from './session.js';
import {
  describeStartupFailure,
  installationChange,
  listRelatedProcesses,
  snapshotInstallation,
  type InstallationSnapshot,
  type StartupFailure,
} from './startup.js';

/**
 * Chromium-specific launch options, merged with `DriverLaunchOptions` (`headless`, `timeoutMs`,
 * `signal`).
 *
 * @example
 * ```ts
 * import type { ChromiumLaunchOptions } from '@prismtest/web';
 *
 * const opts: ChromiumLaunchOptions = {
 *   executablePath: '/usr/bin/chromium',
 *   viewport: { width: 1280, height: 720 },
 *   testIdAttribute: 'data-test',
 * };
 * const edge: ChromiumLaunchOptions = { channel: 'msedge' };
 * ```
 */
export interface ChromiumLaunchOptions {
  /**
   * Browser to launch. Default: `$PRISM_CHROMIUM_PATH`, else the first of Chrome, Chromium and
   * Edge found in their standard install locations. Not together with `channel`.
   */
  readonly executablePath?: string;
  /**
   * A branded browser to launch from its standard install locations: `'msedge'` for stable
   * Microsoft Edge, `'chrome'` for stable Google Chrome. Set, it ignores `$PRISM_CHROMIUM_PATH`,
   * and a missing browser fails the launch (`unsupported`) instead of using another one. Default:
   * no channel (see `executablePath`).
   */
  readonly channel?: ChromiumChannel;
  /** Extra command-line flags, appended after Prism's. */
  readonly args?: readonly string[];
  /**
   * Viewport in CSS pixels. Default 1280×720. `null` keeps the browser window's own size
   * (headed runs).
   */
  readonly viewport?: { readonly width: number; readonly height: number } | null;
  /** `devicePixelRatio` to emulate. Default: the browser's own (1 when headless). */
  readonly deviceScaleFactor?: number;
  /** Attribute read into node `testId`. Default `data-testid`. */
  readonly testIdAttribute?: string;
  /**
   * Pass `--no-sandbox`. Default: `true` only when running as root on Linux, where Chrome
   * refuses to start with its sandbox (typical in containers).
   */
  readonly noSandbox?: boolean;
  /** Extra environment variables for the browser process. */
  readonly env?: Readonly<Record<string, string>>;
  /** Snapshots kept for node targets (protocol.md §7.2). Default 4. */
  readonly snapshotRetain?: number;
}

/**
 * The options schema of the Chromium driver (launch.md §9): `launch()` and the config's `use`
 * reject a key outside it (`headles`, `executablepath`) with a "did you mean". The mapped type
 * keeps its keys in step with {@link ChromiumLaunchOptions}: adding an option there without
 * declaring it here (or declaring one that is not there) is a type error. It does not check the
 * value types: that `executablePath` is declared `'string'` is kept right by hand
 * (`driver-options.test.ts` checks the rejections of some of them).
 */
const CHROMIUM_OPTIONS: {
  readonly [K in keyof Required<ChromiumLaunchOptions>]: DriverOptionType | DriverOptionSpec;
} = {
  executablePath: { type: 'string', example: "executablePath: '/usr/bin/chromium'" },
  args: { type: 'string[]', example: "args: ['--lang=de']" },
  channel: { type: { enum: [...CHROMIUM_CHANNELS] }, example: "channel: 'msedge'" },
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
  testIdAttribute: { type: 'string', example: "testIdAttribute: 'data-test'" },
  noSandbox: 'boolean',
  env: { type: 'string-record', example: "env: { TZ: 'Europe/Berlin' }" },
  snapshotRetain: { type: 'integer', example: 'snapshotRetain: 8' },
};

const DEFAULT_VIEWPORT = { width: 1280, height: 720 } as const;
const LAUNCH_TIMEOUT_MS = 30_000;

function instanceId(): string {
  // 8 lower-case base32 characters, like agent instance IDs (protocol.md §5.3).
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  return [...randomBytes(8)].map((byte) => alphabet[byte % 32]).join('');
}

/**
 * Code of the Node process warning emitted when `close()` could not confirm that the
 * browser's processes are gone (`close()` still resolves; it never hangs on this). The value,
 * `'PRISM_BROWSER_SHUTDOWN'`, is stable.
 *
 * @example
 * ```ts
 * import { SHUTDOWN_WARNING_CODE } from '@prismtest/web';
 *
 * process.on('warning', (w) => {
 *   if ((w as NodeJS.ErrnoException).code === SHUTDOWN_WARNING_CODE) console.log(w.message);
 * });
 * ```
 */
export const SHUTDOWN_WARNING_CODE = 'PRISM_BROWSER_SHUTDOWN';

/**
 * `close()` resolves even when the browser's process tree did not clear within the launcher's
 * bound (`DriverSession.close()` has no result to carry it), so say so as a Node process
 * warning: printed to stderr by default, and observable with `process.on('warning')`.
 */
function reportKill(outcome: KillOutcome): void {
  if (outcome.cleared) return;
  process.emitWarning(outcome.warning ?? 'The browser did not shut down cleanly.', {
    code: SHUTDOWN_WARNING_CODE,
  });
}

/**
 * After the browser closed its DevTools pipe during the launch: how long to wait for it to exit
 * and for its stderr to end before it is killed. Both normally follow the close within
 * milliseconds; the wait ends as soon as they have happened.
 */
const STARTUP_EXIT_WAIT_MS = 1_000;

/**
 * Gathers why the browser closed its DevTools pipe before answering (P0-27p): its exit, its
 * complete stderr, a change of its installation since `before`, and the other copies of it
 * and updaters running now. Returns `undefined` as soon as `signal` aborts (the caller
 * cancelled, or the launch deadline passed), so that is answered without the extra wait.
 */
async function startupFailure(
  browser: BrowserProcess,
  executablePath: string,
  before: InstallationSnapshot,
  signal: AbortSignal,
): Promise<Omit<StartupFailure, 'stderr'> | undefined> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<'aborted'>((resolve) => {
    onAbort = () => resolve('aborted');
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, STARTUP_EXIT_WAIT_MS);
    });
    const waited = await Promise.race([
      Promise.race([Promise.all([browser.exited, browser.stderrDone]), bound]),
      aborted,
    ]);
    if (waited === 'aborted') return undefined;
    const exit = browser.exitStatus();
    const change = installationChange(before, snapshotInstallation(executablePath));
    const processes = await Promise.race([
      listRelatedProcesses(executablePath, browser.pid),
      aborted,
    ]);
    if (processes === 'aborted') return undefined;
    return {
      exit,
      waitedMs: STARTUP_EXIT_WAIT_MS,
      ...(change === undefined ? {} : { installationChange: change }),
      ...(processes === undefined ? {} : { processes }),
    };
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
}

function hostOs(): string {
  const names: Record<string, string> = { Darwin: 'macOS', Windows_NT: 'Windows', Linux: 'Linux' };
  return `${names[type()] ?? type()} ${release()}`;
}

/**
 * Creates the Chromium driver: launches a local Chrome, Chromium or Edge with a fresh profile
 * and drives one tab over the Chrome DevTools Protocol (WEB-1). No Playwright, Puppeteer or
 * chromedriver is involved, and nothing is downloaded: the browser must be installed. The driver
 * declares its options (`driver.options`), so `launch()` and the config's `use` reject an unknown
 * key such as `headles` with a "did you mean".
 *
 * @returns A `Driver` for platform `web`.
 *
 * @example
 * ```ts
 * import { createChromiumDriver } from '@prismtest/web';
 *
 * const driver = createChromiumDriver();
 * const session = await driver.launch({ headless: true });
 * await session.navigate?.('https://example.com');
 * const png = await session.screenshot();
 * await session.close();
 * ```
 */
export function createChromiumDriver(): Driver<ChromiumLaunchOptions> {
  return {
    name: '@prismtest/web',
    platforms: ['web'],
    options: CHROMIUM_OPTIONS,
    launch: (options) => launchChromium(options ?? {}),
  };
}

/**
 * The Chromium driver (WEB-1). See {@link createChromiumDriver}.
 *
 * @example
 * ```ts
 * import { chromium } from '@prismtest/web';
 *
 * const session = await chromium.launch({ headless: true });
 * await session.navigate?.('data:text/html,<h1>Hello</h1>');
 * const snapshot = await session.tree();
 * console.log(snapshot.root.children);
 * await session.close();
 * ```
 */
export const chromium: Driver<ChromiumLaunchOptions> = createChromiumDriver();

async function launchChromium(
  options: DriverLaunchOptions & ChromiumLaunchOptions,
): Promise<DriverSession> {
  // A function, so TypeScript does not narrow `aborted` for the rest of the launch.
  const callerAborted = (): boolean => options.signal?.aborted === true;
  if (callerAborted()) {
    throw new PrismError({ code: 'cancelled', message: 'launch was cancelled before it started.' });
  }
  if (options.app !== undefined) {
    throw new PrismError({
      code: 'invalid-request',
      message:
        'The Chromium driver opens web pages, not apps. Remove `app` and call navigate() with a URL.',
      details: { param: 'app' },
    });
  }
  const channel = options.channel;
  if (channel !== undefined && !CHROMIUM_CHANNELS.includes(channel)) {
    throw new PrismError({
      code: 'invalid-request',
      message: `channel must be one of ${CHROMIUM_CHANNELS.map((c) => `'${c}'`).join(', ')}, but got ${JSON.stringify(channel)}. For example: channel: 'msedge'.`,
      details: { param: 'channel' },
    });
  }
  if (
    channel !== undefined &&
    options.executablePath !== undefined &&
    options.executablePath !== ''
  ) {
    throw new PrismError({
      code: 'invalid-request',
      message: `Set either channel or executablePath, not both: channel '${channel}' picks ${CHROMIUM_CHANNEL_NAMES[channel]} from its standard install locations, executablePath names one executable.`,
      details: { param: 'channel' },
    });
  }
  const discovery = findChromium({
    ...(options.executablePath === undefined ? {} : { executablePath: options.executablePath }),
    ...(channel === undefined ? {} : { channel }),
  });
  if (discovery.path === undefined && channel !== undefined) {
    const product = CHROMIUM_CHANNEL_NAMES[channel];
    throw new PrismError({
      code: 'unsupported',
      message: `${product} (channel '${channel}') was not found. Install its stable release, or remove channel to use any Chrome, Chromium or Edge. Prism never downloads a browser. Looked in: ${discovery.searched.join(', ')}`,
      details: { feature: 'browser', channel, searched: discovery.searched },
    });
  }
  if (discovery.path === undefined) {
    throw new PrismError({
      code: 'unsupported',
      message: `No Chrome, Chromium or Edge was found. Install one, or set ${CHROMIUM_PATH_ENV} (or the executablePath option) to the browser executable. Looked in: ${discovery.searched.join(', ')}`,
      details: { feature: 'browser', searched: discovery.searched },
    });
  }
  const headless = options.headless ?? true;
  const viewport = options.viewport === undefined ? DEFAULT_VIEWPORT : options.viewport;
  const timeoutMs = options.timeoutMs ?? LAUNCH_TIMEOUT_MS;
  const noSandbox = options.noSandbox ?? (process.platform === 'linux' && process.getuid?.() === 0);

  // Compared with the installation after a failed start, to name an in-place update (P0-27p).
  const installation = snapshotInstallation(discovery.path);
  let browser: BrowserProcess;
  try {
    browser = await launchBrowserProcess({
      executablePath: discovery.path,
      headless,
      noSandbox,
      ...(viewport === null || headless ? {} : { windowSize: viewport }),
      ...(options.args === undefined ? {} : { args: options.args }),
      ...(options.env === undefined ? {} : { env: options.env }),
    });
  } catch (err) {
    throw new PrismError({
      code: 'app-not-running',
      message: `Could not start the browser at ${discovery.path} (${(err as Error).message}). Check that the path is an executable Chrome, Chromium or Edge${discovery.source === 'env' ? ` (it came from ${CHROMIUM_PATH_ENV})` : ''}.`,
      details: { executablePath: discovery.path },
      cause: err,
    });
  }

  const cdp = new CdpConnection(browser.transport);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`timed out after ${timeoutMs} ms`)),
    timeoutMs,
  );
  const onCallerAbort = (): void => controller.abort(new Error('cancelled'));
  if (callerAborted()) onCallerAbort();
  else options.signal?.addEventListener('abort', onCallerAbort, { once: true });
  const { signal } = controller;

  try {
    const version = await cdp.send<{ product: string }>('Browser.getVersion', {}, { signal });
    const { targetInfos } = await cdp.send<{
      targetInfos: { targetId: string; type: string }[];
    }>('Target.getTargets', {}, { signal });
    let targetId = targetInfos.find((t) => t.type === 'page')?.targetId;
    if (targetId === undefined) {
      ({ targetId } = await cdp.send<{ targetId: string }>(
        'Target.createTarget',
        { url: 'about:blank' },
        { signal },
      ));
    }
    const { sessionId } = await cdp.send<{ sessionId: string }>(
      'Target.attachToTarget',
      { targetId, flatten: true },
      { signal },
    );
    const page = { sessionId, signal };
    // Before the first navigation, so every document the tests load runs its scripts.
    const closedRoots = await installClosedRootCheck(
      cdp,
      { targetId, sessionId, worldName: ISOLATED_WORLD },
      options.args ?? [],
      signal,
    );
    await Promise.all([
      // Downloads are not handled yet (WEB-4): refuse them, so a test never writes into the
      // user's Downloads folder. A navigation to a download still succeeds (protocol.md §6.3).
      cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }, { signal }),
      cdp.send('Page.enable', {}, page),
      cdp.send('Page.setLifecycleEventsEnabled', { enabled: true }, page),
      viewport === null
        ? Promise.resolve()
        : cdp.send(
            'Emulation.setDeviceMetricsOverride',
            {
              width: viewport.width,
              height: viewport.height,
              deviceScaleFactor: options.deviceScaleFactor ?? 0,
              mobile: false,
            },
            page,
          ),
    ]);
    const screen = await cdp.send<{
      result: { value: { width: number; height: number; scale: number } };
    }>('Runtime.evaluate', { expression: VIEWPORT_SOURCE, returnByValue: true }, page);
    const { width, height, scale } = screen.result.value;
    const id = instanceId();
    const productVersion = version.product.split('/')[1] ?? version.product;
    let shutdown: Promise<void> | undefined;
    return new ChromiumSession({
      cdp,
      sessionId,
      targetId,
      instanceId: id,
      testIdAttribute: options.testIdAttribute ?? 'data-testid',
      ...(closedRoots === undefined ? {} : { closedRoots }),
      ...(options.snapshotRetain === undefined ? {} : { snapshotRetain: options.snapshotRetain }),
      browserProcess: {
        pid: browser.pid,
        userDataDir: browser.userDataDir,
        exited: browser.exited,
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
          browser: { name: channel ?? 'chromium', version: productVersion },
        },
      },
      shutdown: () => {
        shutdown ??= (async () => {
          await cdp
            .send('Browser.close', {}, { signal: AbortSignal.timeout(2_000) })
            .catch(() => undefined);
          cdp.close();
          reportKill(await browser.kill(2_000));
        })();
        return shutdown;
      },
    });
  } catch (err) {
    // The browser closed the pipe (it exited or is exiting), unlike a timeout or a CDP error.
    const pipeClosed = cdp.closed && !signal.aborted;
    const startup = pipeClosed
      ? await startupFailure(browser, discovery.path, installation, signal)
      : undefined;
    cdp.close();
    reportKill(await browser.kill(0));
    if (isPrismError(err)) throw err;
    const reason = signal.aborted ? (signal.reason as Error).message : (err as Error).message;
    const cancelled = callerAborted();
    const output = maskUrlsIn(browser.stderrTail());
    throw new PrismError({
      code: cancelled ? 'cancelled' : signal.aborted ? 'timeout' : 'app-not-running',
      message: `The browser at ${discovery.path} started but its DevTools connection failed (${reason}).${
        startup === undefined
          ? output === ''
            ? ''
            : ` Browser output:\n${output}`
          : describeStartupFailure({ ...startup, stderr: output })
      }`,
      details: {
        executablePath: discovery.path,
        ...(startup === undefined
          ? {}
          : {
              exit: startup.exit ?? null,
              ...(startup.installationChange === undefined
                ? {}
                : { installationChange: startup.installationChange }),
            }),
      },
      cause: err,
    });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }
}
