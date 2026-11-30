import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { accessSync, constants, rmSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import type { Readable, Writable } from 'node:stream';

import { PipeTransport } from './cdp/transport.js';

/**
 * Environment variable naming the Chromium-family executable to launch; used when the
 * `executablePath` launch option is not given.
 *
 * @example
 * ```ts
 * import { CHROMIUM_PATH_ENV } from '@prismtest/web';
 *
 * process.env[CHROMIUM_PATH_ENV] = '/opt/chromium/chrome';
 * ```
 */
export const CHROMIUM_PATH_ENV = 'PRISM_CHROMIUM_PATH';

/**
 * What {@link findChromium} looks at. Every field defaults to the real process; tests inject
 * their own.
 *
 * @example
 * ```ts
 * import type { DiscoveryEnv } from '@prismtest/web';
 *
 * const env: DiscoveryEnv = { platform: 'linux', env: { PATH: '/usr/bin' }, isExecutable: () => false };
 * ```
 */
export interface DiscoveryEnv {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  readonly isExecutable?: (path: string) => boolean;
}

/**
 * Result of {@link findChromium}.
 *
 * @example
 * ```ts
 * import type { ChromiumDiscovery } from '@prismtest/web';
 *
 * const show = (d: ChromiumDiscovery) => d.path ?? `not found; looked in ${d.searched.join(', ')}`;
 * ```
 */
export interface ChromiumDiscovery {
  /** The executable to launch, or `undefined` when none was found. */
  readonly path: string | undefined;
  /** Where the path came from. */
  readonly source: 'option' | 'env' | 'system' | undefined;
  /** Every location that was checked, in order (for error messages). */
  readonly searched: readonly string[];
}

function defaultIsExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const LINUX_NAMES = [
  'google-chrome-stable',
  'google-chrome',
  'chromium',
  'chromium-browser',
  'microsoft-edge-stable',
  'microsoft-edge',
];

/**
 * Standard install locations of Chrome, Chromium and Edge for a platform, most preferred first.
 *
 * @param platform - `process.platform` value.
 * @param env - Environment variables (`PATH`, `PROGRAMFILES`, `LOCALAPPDATA`, …).
 * @param home - The user's home directory (macOS per-user applications).
 * @returns Absolute candidate paths; they may not exist.
 *
 * @example
 * ```ts
 * import { chromiumCandidates } from './launcher.js'; // internal module
 *
 * chromiumCandidates('darwin', {}, '/Users/ada')[0];
 * // '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
 * ```
 */
export function chromiumCandidates(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string[] {
  if (platform === 'darwin') {
    const apps = [
      'Google Chrome.app/Contents/MacOS/Google Chrome',
      'Chromium.app/Contents/MacOS/Chromium',
      'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      'Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    ];
    return [
      ...apps.map((app) => `/Applications/${app}`),
      ...apps.map((app) => `${home}/Applications/${app}`),
    ];
  }
  if (platform === 'win32') {
    const roots = [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env['LOCALAPPDATA']].filter(
      (root): root is string => root !== undefined && root !== '',
    );
    const relative = [
      'Google\\Chrome\\Application\\chrome.exe',
      'Chromium\\Application\\chrome.exe',
      'Microsoft\\Edge\\Application\\msedge.exe',
    ];
    return relative.flatMap((rel) => roots.map((root) => `${root}\\${rel}`));
  }
  // POSIX rules whatever the host is, so the Linux list is the same when computed elsewhere.
  const pathDirs = (env['PATH'] ?? '').split(posix.delimiter).filter((dir) => dir !== '');
  const fixed = ['/opt/google/chrome/chrome', '/snap/bin/chromium'];
  const fromPath = LINUX_NAMES.flatMap((name) => pathDirs.map((dir) => posix.join(dir, name)));
  return [...new Set([...fromPath, ...fixed])];
}

/**
 * Finds a Chromium-family browser to launch. Order: the explicit `executablePath`, then the
 * `PRISM_CHROMIUM_PATH` environment variable, then standard install locations of Chrome,
 * Chromium and Edge. Nothing is ever downloaded.
 *
 * An explicit path or the environment variable is returned as given when it does not exist,
 * so the launch error names the path the user chose instead of silently using another browser.
 *
 * @param executablePath - Explicit path from launch options, if any.
 * @param discovery - Overrides for tests.
 * @returns The path, its source and every location checked.
 *
 * @example
 * ```ts
 * import { findChromium } from '@prismtest/web';
 *
 * const { path, searched } = findChromium();
 * if (path === undefined) throw new Error(`No Chrome found. Looked in: ${searched.join(', ')}`);
 * ```
 */
export function findChromium(
  executablePath?: string,
  discovery: DiscoveryEnv = {},
): ChromiumDiscovery {
  const env = discovery.env ?? process.env;
  if (executablePath !== undefined && executablePath !== '') {
    return { path: executablePath, source: 'option', searched: [executablePath] };
  }
  const fromEnv = env[CHROMIUM_PATH_ENV];
  if (fromEnv !== undefined && fromEnv !== '') {
    return { path: fromEnv, source: 'env', searched: [`$${CHROMIUM_PATH_ENV}=${fromEnv}`] };
  }
  const isExecutable = discovery.isExecutable ?? defaultIsExecutable;
  const searched = chromiumCandidates(
    discovery.platform ?? process.platform,
    env,
    discovery.home ?? homedir(),
  );
  const path = searched.find((candidate) => isExecutable(candidate));
  return { path, source: path === undefined ? undefined : 'system', searched };
}

/**
 * Inputs to {@link chromiumArgs}.
 *
 * @example
 * ```ts
 * import type { ChromiumArgsOptions } from './launcher.js'; // internal module
 *
 * const opts: ChromiumArgsOptions = { userDataDir: '/tmp/prism-1', headless: true, noSandbox: false };
 * ```
 */
export interface ChromiumArgsOptions {
  readonly userDataDir: string;
  readonly headless: boolean;
  /** Adds `--no-sandbox`; needed when running as root (containers). */
  readonly noSandbox: boolean;
  /** Initial window size (headed) in CSS pixels. */
  readonly windowSize?: { readonly width: number; readonly height: number };
  /** Extra flags, appended last so they can override ours. */
  readonly extraArgs?: readonly string[];
}

/**
 * Builds the command-line flags for a test browser: CDP over a pipe, a fresh profile, and
 * background features (sync, updates, first-run UI, throttling) switched off so runs are
 * repeatable and fast.
 *
 * @param options - Profile directory, headless mode and extras.
 * @returns Flags, ending with the initial URL `about:blank`.
 *
 * @example
 * ```ts
 * import { chromiumArgs } from './launcher.js'; // internal module
 *
 * const args = chromiumArgs({ userDataDir: '/tmp/p', headless: true, noSandbox: false });
 * args.includes('--remote-debugging-pipe'); // true
 * ```
 */
export function chromiumArgs(options: ChromiumArgsOptions): string[] {
  const args = [
    '--remote-debugging-pipe',
    `--user-data-dir=${options.userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-breakpad',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-sync',
    '--disable-client-side-phishing-detection',
    '--disable-hang-monitor',
    '--disable-popup-blocking',
    '--disable-prompt-on-repost',
    '--disable-domain-reliability',
    '--disable-search-engine-choice-screen',
    '--no-service-autorun',
    '--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider',
    '--metrics-recording-only',
    '--password-store=basic',
    '--use-mock-keychain',
    '--mute-audio',
  ];
  if (options.headless) args.push('--headless=new', '--hide-scrollbars');
  if (options.noSandbox) args.push('--no-sandbox');
  if (options.windowSize !== undefined) {
    args.push(`--window-size=${options.windowSize.width},${options.windowSize.height}`);
  }
  args.push(...(options.extraArgs ?? []), 'about:blank');
  return args;
}

/**
 * A running browser process with its CDP pipe.
 *
 * @example
 * ```ts
 * import { launchBrowserProcess } from './launcher.js'; // internal module
 *
 * const browser = await launchBrowserProcess({ executablePath: '/usr/bin/google-chrome', headless: true });
 * // … speak CDP over browser.transport …
 * await browser.kill();
 * ```
 */
export interface BrowserProcess {
  readonly pid: number | undefined;
  readonly executablePath: string;
  readonly userDataDir: string;
  readonly transport: PipeTransport;
  /** Resolves when the process has exited. */
  readonly exited: Promise<void>;
  /** The last lines the browser wrote to stderr, for error messages. */
  stderrTail(): string;
  /**
   * Waits up to `graceMs` for the process to exit on its own (after `Browser.close`), then
   * kills it and its process group, and removes the temporary profile. Idempotent.
   */
  kill(graceMs?: number): Promise<void>;
}

/**
 * Options for {@link launchBrowserProcess}.
 *
 * @example
 * ```ts
 * import type { BrowserProcessOptions } from './launcher.js'; // internal module
 *
 * const opts: BrowserProcessOptions = { executablePath: '/usr/bin/chromium', headless: false };
 * ```
 */
export interface BrowserProcessOptions {
  readonly executablePath: string;
  readonly headless: boolean;
  readonly noSandbox?: boolean;
  readonly windowSize?: { readonly width: number; readonly height: number };
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

const live = new Set<ChildProcess>();
/** Temporary profiles not removed yet; the exit hook removes what `kill()` did not. */
const liveProfiles = new Set<string>();
let exitHookInstalled = false;

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  const running = child.exitCode === null && child.signalCode === null;
  if (process.platform === 'win32') {
    // No process groups: taskkill /T ends the browser and every child it started.
    if (running) {
      const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      if (result.status !== 0) child.kill();
    }
    return;
  }
  try {
    // The browser leads its own process group (spawned detached), so this also reaches
    // renderers, the GPU process and the zygote, even if the browser itself already exited.
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // ESRCH: the whole group is gone already.
    if (running) child.kill('SIGKILL');
  }
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Last resort if the test process exits without closing its sessions. Only synchronous
  // work runs in an 'exit' handler.
  process.once('exit', () => {
    for (const child of live) killTree(child);
    for (const dir of liveProfiles) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // The killed browser may still hold files (Windows); nothing more can be done here.
      }
    }
  });
}

/**
 * Starts a Chromium-family browser with a fresh temporary profile and CDP over a pipe. The
 * caller speaks CDP over `transport` and must call `kill()` at the end.
 *
 * @param options - Executable, headless mode and extras.
 * @returns The running process.
 * @throws Error when the executable cannot be started.
 *
 * @example
 * ```ts
 * import { CdpConnection, launchBrowserProcess } from './launcher.js'; // internal module
 *
 * const browser = await launchBrowserProcess({ executablePath: '/usr/bin/google-chrome', headless: true });
 * const cdp = new CdpConnection(browser.transport);
 * console.log(await cdp.send('Browser.getVersion'));
 * await cdp.send('Browser.close').catch(() => undefined);
 * await browser.kill();
 * ```
 */
export async function launchBrowserProcess(
  options: BrowserProcessOptions,
): Promise<BrowserProcess> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'prism-chromium-'));
  const args = chromiumArgs({
    userDataDir,
    headless: options.headless,
    noSandbox: options.noSandbox ?? false,
    ...(options.windowSize === undefined ? {} : { windowSize: options.windowSize }),
    ...(options.args === undefined ? {} : { extraArgs: options.args }),
  });
  const child = spawn(options.executablePath, args, {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    env: { ...process.env, ...options.env },
    windowsHide: true,
  });
  live.add(child);
  liveProfiles.add(userDataDir);
  installExitHook();

  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000);
  });
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
  void exited.then(() => live.delete(child));

  const removeProfile = async (): Promise<void> => {
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
      () => undefined,
    );
    liveProfiles.delete(userDataDir);
  };

  const spawned = await new Promise<Error | undefined>((resolve) => {
    child.once('spawn', () => resolve(undefined));
    child.once('error', (err) => resolve(err));
  });
  if (spawned !== undefined) {
    await removeProfile();
    throw spawned;
  }

  const transport = new PipeTransport(child.stdio[3] as Writable, child.stdio[4] as Readable);
  let killing: Promise<void> | undefined;
  return {
    pid: child.pid,
    executablePath: options.executablePath,
    userDataDir,
    transport,
    exited,
    stderrTail: () => stderr.trim().split('\n').slice(-15).join('\n'),
    kill(graceMs = 2_000) {
      killing ??= (async () => {
        let timer: NodeJS.Timeout | undefined;
        const grace = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, graceMs);
        });
        await Promise.race([exited, grace]);
        clearTimeout(timer);
        transport.close();
        killTree(child);
        await exited;
        await removeProfile();
      })();
      return killing;
    },
  };
}
