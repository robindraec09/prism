import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import type { Readable, Writable } from 'node:stream';

import { PipeTransport } from './cdp/transport.js';
import type { BrowserExit } from './startup.js';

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
  /** The channel that was looked for, when one was asked for. */
  readonly channel?: ChromiumChannel;
}

/**
 * A branded browser of the Chromium family, by its stable release channel: `'chrome'` is Google
 * Chrome, `'msedge'` is Microsoft Edge. Beta, Dev and Canary builds are never picked.
 *
 * @example
 * ```ts
 * import type { ChromiumChannel } from '@prismtest/web';
 *
 * const channel: ChromiumChannel = 'msedge';
 * ```
 */
export type ChromiumChannel = 'chrome' | 'msedge';

/**
 * Every {@link ChromiumChannel}, in the order error messages list them.
 *
 * @example
 * ```ts
 * import { CHROMIUM_CHANNELS } from '@prismtest/web';
 *
 * CHROMIUM_CHANNELS.includes('msedge'); // true
 * ```
 */
export const CHROMIUM_CHANNELS: readonly ChromiumChannel[] = ['chrome', 'msedge'];

/**
 * The product name of each channel, for messages and `prism doctor`.
 *
 * @example
 * ```ts
 * import { CHROMIUM_CHANNEL_NAMES } from '@prismtest/web';
 *
 * CHROMIUM_CHANNEL_NAMES.msedge; // 'Microsoft Edge'
 * ```
 */
export const CHROMIUM_CHANNEL_NAMES: Readonly<Record<ChromiumChannel, string>> = {
  chrome: 'Google Chrome',
  msedge: 'Microsoft Edge',
};

/**
 * What {@link findChromium} looks for.
 *
 * @example
 * ```ts
 * import { findChromium, type FindChromiumOptions } from '@prismtest/web';
 *
 * const options: FindChromiumOptions = { channel: 'msedge' };
 * findChromium(options).path; // for example '/usr/bin/microsoft-edge-stable'
 * ```
 */
export interface FindChromiumOptions {
  /** An explicit executable; wins over everything else. */
  readonly executablePath?: string;
  /**
   * A branded browser to find in its standard install locations. Set, it is the only thing
   * looked for: `PRISM_CHROMIUM_PATH` is ignored, so a variable meant for the default browser
   * never swaps in another one.
   */
  readonly channel?: ChromiumChannel;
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

/** Stable-channel install locations of each branded browser, per platform. */
const CHANNEL_LOCATIONS: Readonly<
  Record<ChromiumChannel, { linuxNames: string[]; linuxFixed: string[]; mac: string; win: string }>
> = {
  chrome: {
    linuxNames: ['google-chrome-stable', 'google-chrome'],
    linuxFixed: ['/opt/google/chrome/chrome'],
    mac: 'Google Chrome.app/Contents/MacOS/Google Chrome',
    win: 'Google\\Chrome\\Application\\chrome.exe',
  },
  msedge: {
    linuxNames: ['microsoft-edge-stable', 'microsoft-edge'],
    linuxFixed: ['/opt/microsoft/msedge/msedge'],
    mac: 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    win: 'Microsoft\\Edge\\Application\\msedge.exe',
  },
};

/**
 * Standard install locations of one channel's stable browser for a platform, most preferred
 * first: on Linux the names on `PATH`, then the vendor's own folder under `/opt`; on macOS the
 * app in `/Applications`, then in `~/Applications`; on Windows the machine-wide program folders
 * (64-bit, then 32-bit, where Edge installs), then the per-user one.
 *
 * @param channel - The browser to look for.
 * @param platform - `process.platform` value.
 * @param env - Environment variables (`PATH`, `PROGRAMFILES`, `LOCALAPPDATA`, …).
 * @param home - The user's home directory (macOS per-user applications).
 * @returns Absolute candidate paths; they may not exist.
 *
 * @example
 * ```ts
 * import { channelCandidates } from './launcher.js'; // internal module
 *
 * channelCandidates('msedge', 'darwin', {}, '/Users/ada')[0];
 * // '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
 * ```
 */
export function channelCandidates(
  channel: ChromiumChannel,
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string[] {
  const where = CHANNEL_LOCATIONS[channel];
  if (platform === 'darwin')
    return [`/Applications/${where.mac}`, `${home}/Applications/${where.mac}`];
  if (platform === 'win32') return windowsRoots(env).map((root) => `${root}\\${where.win}`);
  const pathDirs = (env['PATH'] ?? '').split(posix.delimiter).filter((dir) => dir !== '');
  const fromPath = where.linuxNames.flatMap((name) => pathDirs.map((dir) => posix.join(dir, name)));
  return [...new Set([...fromPath, ...where.linuxFixed])];
}

function windowsRoots(env: Readonly<Record<string, string | undefined>>): string[] {
  return [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env['LOCALAPPDATA']].filter(
    (root): root is string => root !== undefined && root !== '',
  );
}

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
    const roots = windowsRoots(env);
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
 * Finds a Chromium-family browser to launch. Order: the explicit `executablePath`; then, with a
 * `channel`, that browser's standard install locations only; else the `PRISM_CHROMIUM_PATH`
 * environment variable, then standard install locations of Chrome, Chromium and Edge. Nothing
 * is ever downloaded.
 *
 * An explicit path or the environment variable is returned as given when it does not exist,
 * so the launch error names the path the user chose instead of silently using another browser.
 *
 * @param options - An explicit path from launch options, or `{ executablePath, channel }`.
 * @param discovery - Overrides for tests.
 * @returns The path, its source and every location checked.
 *
 * @example
 * ```ts
 * import { findChromium } from '@prismtest/web';
 *
 * const { path, searched } = findChromium();
 * if (path === undefined) throw new Error(`No Chrome found. Looked in: ${searched.join(', ')}`);
 * const edge = findChromium({ channel: 'msedge' }).path; // undefined without Edge
 * ```
 */
export function findChromium(
  options?: string | FindChromiumOptions,
  discovery: DiscoveryEnv = {},
): ChromiumDiscovery {
  const { executablePath, channel } =
    typeof options === 'string' ? { executablePath: options, channel: undefined } : (options ?? {});
  const env = discovery.env ?? process.env;
  const withChannel = channel === undefined ? {} : { channel };
  if (executablePath !== undefined && executablePath !== '') {
    return { path: executablePath, source: 'option', searched: [executablePath], ...withChannel };
  }
  const isExecutable = discovery.isExecutable ?? defaultIsExecutable;
  const platform = discovery.platform ?? process.platform;
  const home = discovery.home ?? homedir();
  if (channel !== undefined) {
    const searched = channelCandidates(channel, platform, env, home);
    const path = searched.find((candidate) => isExecutable(candidate));
    return { path, source: path === undefined ? undefined : 'system', searched, channel };
  }
  const fromEnv = env[CHROMIUM_PATH_ENV];
  if (fromEnv !== undefined && fromEnv !== '') {
    return { path: fromEnv, source: 'env', searched: [`$${CHROMIUM_PATH_ENV}=${fromEnv}`] };
  }
  const searched = chromiumCandidates(platform, env, home);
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
  const { features, rest } = mergeFeatureFlags(LAUNCHER_DISABLED_FEATURES, options.extraArgs ?? []);
  args.push(...features, ...rest, 'about:blank');
  return args;
}

/**
 * Chrome features the launcher turns off. AnnotatedPageContentExtraction and Glic each make
 * Chrome extract the page's content for AI features about a second after each page load
 * settles. That lays out content which `content-visibility: auto` skips, so `tree()` would
 * change on its own (P0-27k).
 */
export const LAUNCHER_DISABLED_FEATURES: readonly string[] = [
  'Translate',
  'OptimizationHints',
  'MediaRouter',
  'DialMediaRouteProvider',
  'AnnotatedPageContentExtraction',
  'Glic',
];

/**
 * Merges the launcher's disabled features with the `--disable-features=` and
 * `--enable-features=` flags in the caller's arguments. Chrome obeys only the last copy of each
 * flag, so a caller's own `--disable-features=X` would otherwise turn every launcher default
 * back on. The result has one `--disable-features` (the launcher's names, then the caller's)
 * and, if the caller gave any, one `--enable-features` (the caller's names, in order); a
 * feature the caller enables is taken out of the launcher's list, so callers can still turn one
 * back on. Names are compared without their parameters (`Name:param/value`, `Name<Trial`).
 *
 * @param defaults - The launcher's disabled features.
 * @param extraArgs - The caller's arguments.
 * @returns The feature flags, and the caller's other arguments in their order.
 *
 * @example
 * ```ts
 * import { mergeFeatureFlags } from './launcher.js'; // internal module
 *
 * mergeFeatureFlags(['Translate', 'Glic'], ['--disable-features=IsolateOrigins', '--lang=de']);
 * // { features: ['--disable-features=Translate,Glic,IsolateOrigins'], rest: ['--lang=de'] }
 * ```
 */
export function mergeFeatureFlags(
  defaults: readonly string[],
  extraArgs: readonly string[],
): { features: string[]; rest: string[] } {
  const disabled: string[] = [];
  const enabled: string[] = [];
  const rest: string[] = [];
  const names = (value: string): string[] => value.split(',').filter((n) => n !== '');
  for (const arg of extraArgs) {
    if (arg.startsWith('--disable-features=')) {
      disabled.push(...names(arg.slice('--disable-features='.length)));
    } else if (arg.startsWith('--enable-features=')) {
      enabled.push(...names(arg.slice('--enable-features='.length)));
    } else {
      rest.push(arg);
    }
  }
  const base = (name: string): string => name.split(/[:<]/)[0] ?? name;
  const turnedOn = new Set(enabled.map(base));
  const allDisabled: string[] = [];
  const seen = new Set<string>();
  for (const name of [...defaults.filter((n) => !turnedOn.has(base(n))), ...disabled]) {
    if (seen.has(name)) continue;
    seen.add(name);
    allDisabled.push(name);
  }
  const features: string[] = [];
  if (allDisabled.length > 0) features.push(`--disable-features=${allDisabled.join(',')}`);
  if (enabled.length > 0) features.push(`--enable-features=${enabled.join(',')}`);
  return { features, rest };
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
   * Resolves once the browser's stderr pipe has ended, so {@link BrowserProcess.stderrTail}
   * holds everything it wrote. Node can report the exit before the last output is read.
   */
  readonly stderrDone: Promise<void>;
  /**
   * How the process exited (code or signal, and milliseconds from the spawn), once Node has
   * seen it exit; `undefined` while it runs. Read before `kill()` to tell an exit of its own
   * (P0-27p) from the kill.
   */
  exitStatus(): BrowserExit | undefined;
  /**
   * Waits up to `graceMs` for the process to exit on its own (after `Browser.close`, or once
   * its CDP pipe is closed), then kills it and its process tree (POSIX: its process group;
   * Windows: a creation-time-checked walk of its process tree, also after it exited on its
   * own, and when that fails every process still naming its profile, see
   * {@link killWindowsBrowserTree}), waits (bounded) until Node has seen the browser exit and
   * none of them is alive, and removes the temporary profile. What is checked differs on
   * Windows; see {@link KillOutcome.cleared}. Never hangs: when the bound expires it resolves
   * anyway, with `cleared: false` and a warning. On Windows the teardown makes one PowerShell
   * run (usually well under 1 s) and takes at most about 8 s after the grace, plus up to 5 s
   * while the event loop is blocked.
   * Idempotent: later calls return the first outcome.
   */
  kill(graceMs?: number): Promise<KillOutcome>;
  /**
   * After `kill()` on Windows: one line saying which teardown path ran (`clean-exit`,
   * `walked`, `listed`, `list-failed`), what was left and how long it took, for logs and
   * test diagnostics. `undefined` before `kill()` has finished, and on POSIX.
   *
   * @internal
   */
  teardownReport(): string | undefined;
}

/**
 * What {@link BrowserProcess.kill} saw after killing the browser.
 *
 * @example
 * ```ts
 * import type { KillOutcome } from './launcher.js'; // internal module
 *
 * const report = (o: KillOutcome) => (o.cleared ? 'all gone' : o.warning);
 * ```
 */
export interface KillOutcome {
  /**
   * `true` when the browser's process tree was seen gone within the wait bound. On POSIX that
   * is the whole process group (zombies do not count). On Windows it depends on how the
   * browser ended:
   * - Usually: Node has seen the browser exit, and the last snapshot of a tree walk, taken
   *   after it ended what it found, shows no process of the browser's tree: none created
   *   under the browser's PID while that PID was the browser's, nor a child of one (P0-27j).
   *   This holds whether the browser exited on its own (the usual close; its exit alone
   *   proves nothing, since the browser process exits before its network service, GPU process
   *   and renderers, P0-27m) or had to be killed.
   * - When the walk did not report: no process whose command line names the browser's
   *   profile folder, nor a child of one, is left in a process listing taken after the kills
   *   (see {@link killWindowsBrowserTree}).
   * - Not reached by the walk: a process whose parent in the tree, other than the browser,
   *   had already exited when it was looked at; Chrome starts all of its processes from the
   *   browser process.
   *
   * `false` when something was still alive at the bound, or (Windows) when neither the walk
   * nor the listing could read the process table in time, so the children were not checked.
   *
   * Not covered on POSIX: Chrome's `chrome_crashpad_handler` runs in a process group of its own,
   * so neither the group kill nor this check reaches it. It exits by itself within about 2 s of
   * the browser. No flag we found stops it from starting: with `--disable-crash-reporter` and
   * `--disable-breakpad`, Chrome for Testing 153 on Linux still started two handlers. On Linux
   * its database is outside the profile (`~/.config/<channel>/Crash Reports`); on macOS Chrome
   * keeps it in `<userDataDir>/Crashpad` (not checked there), where a late write can race the
   * profile's removal. On Windows the handler names the profile on its command line, so a kill
   * reaches it. A profile that survives removal is retried by the exit hook.
   */
  readonly cleared: boolean;
  /** Set when `cleared` is `false`: what was still alive (PIDs, when they can be listed) and for how long. */
  readonly warning?: string;
}

/**
 * How long `kill()` waits, after the kill, for the browser's process tree to go. On POSIX a
 * plain monotonic bound, as before P0-27e. On Windows it bounds the wait for the browser
 * process, counted on a {@link stallTolerantClock} (time the event loop was blocked does not
 * count, up to {@link MAX_STALL_CREDIT_MS} more); process listings there have their own bounds
 * (see {@link killWindowsBrowserTree}).
 */
export const DEFAULT_KILL_WAIT_MS = 3_000;

/**
 * Set to `1` to have `kill()` on Windows list the browser's processes by profile folder after
 * every close (after a forced close's tree walk too), with longer bounds, and report, after a
 * clean exit, as a Node warning with code {@link WINDOWS_CLOSE_DEBUG_WARNING_CODE}, what still
 * named the profile (it is ended either way). Costs one more PowerShell run per close, which
 * may wait 20 s and more when WMI starts cold.
 */
export const DEBUG_WINDOWS_CLOSE_ENV = 'PRISM_DEBUG_WINDOWS_CLOSE';

/** Code of the warning that {@link DEBUG_WINDOWS_CLOSE_ENV} turns on. */
export const WINDOWS_CLOSE_DEBUG_WARNING_CODE = 'PRISM_WINDOWS_CLOSE_DEBUG';

/**
 * Options for {@link waitUntilGone}. `now` and `sleep` default to the real clock; tests pass a
 * fake clock so the bound is exercised without waiting.
 *
 * @example
 * ```ts
 * import type { WaitUntilGoneOptions } from './launcher.js'; // internal module
 *
 * const opts: WaitUntilGoneOptions = { timeoutMs: 3_000 };
 * ```
 */
export interface WaitUntilGoneOptions {
  readonly timeoutMs: number;
  /** First pause between probes; it doubles up to `maxIntervalMs`. Default 5 ms. */
  readonly intervalMs?: number;
  /** Longest pause between probes. Default 50 ms. */
  readonly maxIntervalMs?: number;
  /**
   * Clock in ms. Default `performance.now`, which is monotonic: a wall-clock jump backwards
   * (NTP, a user changing the time) cannot stretch the wait.
   */
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const monotonicNow = (): number => performance.now();

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Polls `isAlive` until it returns `false` or `timeoutMs` has passed. A probe that throws
 * counts as alive (the wait stays bounded either way). This is a bounded poll for processes
 * the OS is tearing down, not a fixed sleep: it returns as soon as the probe says they are
 * gone. A probe may be async; it is awaited, and the bound is checked between probes, so one
 * slow probe can overrun the bound by its own duration (`kill()`'s `ps` probe: at most 500 ms).
 *
 * @param isAlive - Whether anything is still alive.
 * @param options - Bound and pacing.
 * @returns `true` when the probe said "gone" within the bound, else `false`.
 *
 * @example
 * ```ts
 * import { posixGroupAlive, waitUntilGone } from './launcher.js'; // internal module
 *
 * const gone = await waitUntilGone(() => posixGroupAlive(pgid), { timeoutMs: 3_000 });
 * ```
 */
export async function waitUntilGone(
  isAlive: () => boolean | Promise<boolean>,
  options: WaitUntilGoneOptions,
): Promise<boolean> {
  const now = options.now ?? monotonicNow;
  const sleep = options.sleep ?? realSleep;
  const maxIntervalMs = options.maxIntervalMs ?? 50;
  const deadline = now() + options.timeoutMs;
  let interval = options.intervalMs ?? 5;
  const probe = async (): Promise<boolean> => {
    try {
      return await isAlive();
    } catch {
      return true;
    }
  };
  while (await probe()) {
    const left = deadline - now();
    if (left <= 0) return false;
    await sleep(Math.min(interval, left));
    interval = Math.min(interval * 2, maxIntervalMs);
  }
  return true;
}

/**
 * Live (not zombie) members of a process group, read from `/proc` (Linux only). Exited
 * children of a dead browser are reparented to PID 1, and in containers whose PID 1 does not
 * reap orphans they stay zombies for good, which `kill(-pgid, 0)` still counts.
 *
 * @param pgid - Process group ID.
 * @returns PIDs, or `undefined` when `/proc` cannot be read.
 *
 * @example
 * ```ts
 * import { linuxLiveGroupMembers } from './launcher.js'; // internal module
 *
 * linuxLiveGroupMembers(1234); // [1240, 1251]
 * ```
 */
export function linuxLiveGroupMembers(pgid: number): number[] | undefined {
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return undefined;
  }
  const live: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
    } catch {
      continue; // Exited while we looked.
    }
    // "pid (comm) state ppid pgrp …"; comm may contain spaces and parentheses.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const [state, , group] = fields;
    if (group === String(pgid) && state !== 'Z' && state !== 'X') live.push(Number(entry));
  }
  return live;
}

/**
 * Lists the live (not zombie) members of a process group, or returns `undefined` when it cannot
 * tell. Injectable so {@link posixGroupAlive} can be tested with fake listings.
 *
 * @example
 * ```ts
 * import type { LiveGroupMembers } from './launcher.js'; // internal module
 *
 * const none: LiveGroupMembers = () => [];
 * ```
 */
export type LiveGroupMembers = (pgid: number) => number[] | undefined;

/**
 * Live members of a process group in the output of `ps -A -o pid= -o pgid= -o stat=`: one
 * line per process, three whitespace-separated columns, no header. A state starting with `Z`
 * (zombie) or `X` (dead, procps) is not live. Lines that do not parse are skipped.
 *
 * @param output - What `ps` printed.
 * @param pgid - Process group ID.
 * @returns PIDs of the group's live members.
 *
 * @example
 * ```ts
 * import { parsePsGroupMembers } from './launcher.js'; // internal module
 *
 * parsePsGroupMembers('  812   812 Ss\n  815   812 Z\n  900     1 S\n', 812); // [812]
 * ```
 */
export function parsePsGroupMembers(output: string, pgid: number): number[] {
  const live: number[] = [];
  for (const line of output.split('\n')) {
    const [pid, group, state] = line.trim().split(/\s+/);
    if (pid === undefined || group === undefined || state === undefined) continue;
    if (!/^\d+$/.test(pid) || group !== String(pgid)) continue;
    if (state.startsWith('Z') || state.startsWith('X')) continue;
    live.push(Number(pid));
  }
  return live;
}

/**
 * Runs `ps` with the given arguments for {@link psLiveGroupMembers}.
 *
 * @example
 * ```ts
 * import type { RunPs } from './launcher.js'; // internal module
 *
 * const fake: RunPs = () => '  812   812 Ss\n';
 * ```
 */
export type RunPs = (args: readonly string[]) => string | undefined;

/** How long one `ps` run may take; the probe is synchronous, so this bounds its stall. */
const PS_TIMEOUT_MS = 500;

const runPs: RunPs = (args) => {
  const result = spawnSync('ps', args, {
    encoding: 'utf8',
    timeout: PS_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  return result.status === 0 && typeof result.stdout === 'string' ? result.stdout : undefined;
};

/**
 * Live (not zombie) members of a process group, from `ps` (macOS, BSD and other non-Linux
 * POSIX systems). It lists every process (`-A`) and filters by group here, because `-g` means
 * different things to BSD `ps` (it selects no process group) and to procps (a session or group
 * name). `-A` and `-o pid=`, `-o pgid=`, `-o stat=` mean the same in BSD `ps` and procps, and
 * the empty headers suppress the header line.
 *
 * @param pgid - Process group ID.
 * @param run - Runs `ps` and returns its stdout, or `undefined` if it failed; tests pass fakes.
 * @returns PIDs, or `undefined` when `ps` could not be run, failed or timed out.
 *
 * @example
 * ```ts
 * import { psLiveGroupMembers } from './launcher.js'; // internal module
 *
 * psLiveGroupMembers(1234); // [1240, 1251]
 * ```
 */
export function psLiveGroupMembers(pgid: number, run: RunPs = runPs): number[] | undefined {
  const output = run(PS_ARGS);
  return output === undefined ? undefined : parsePsGroupMembers(output, pgid);
}

const PS_ARGS: readonly string[] = ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat='];

/**
 * Runs `ps` without blocking, for {@link psLiveGroupMembersAsync}.
 *
 * @example
 * ```ts
 * import type { RunPsAsync } from './launcher.js'; // internal module
 *
 * const fake: RunPsAsync = () => Promise.resolve('  812   812 Ss\n');
 * ```
 */
export type RunPsAsync = (args: readonly string[]) => Promise<string | undefined>;

const runPsAsync: RunPsAsync = (args) =>
  new Promise((resolve) => {
    execFile(
      'ps',
      [...args],
      { encoding: 'utf8', timeout: PS_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => resolve(err === null ? stdout : undefined),
    );
  });

/**
 * {@link psLiveGroupMembers} without blocking the event loop: `kill()` polls with it, so a
 * slow `ps` delays only the wait, never other work.
 *
 * @param pgid - Process group ID.
 * @param run - Runs `ps` and resolves to its stdout, or `undefined` if it failed; tests pass fakes.
 * @returns PIDs, or `undefined` when `ps` could not be run, failed or timed out.
 *
 * @example
 * ```ts
 * import { psLiveGroupMembersAsync } from './launcher.js'; // internal module
 *
 * await psLiveGroupMembersAsync(1234); // [1240, 1251]
 * ```
 */
export async function psLiveGroupMembersAsync(
  pgid: number,
  run: RunPsAsync = runPsAsync,
): Promise<number[] | undefined> {
  const output = await run(PS_ARGS);
  return output === undefined ? undefined : parsePsGroupMembers(output, pgid);
}

/** Live members of a process group on this system: `/proc` on Linux, `ps` elsewhere. */
const liveGroupMembers: LiveGroupMembers = (pgid) =>
  process.platform === 'linux' ? linuxLiveGroupMembers(pgid) : psLiveGroupMembers(pgid);

/** {@link liveGroupMembers} without blocking: `/proc` reads are fast, `ps` runs async. */
const liveGroupMembersAsync = (pgid: number): Promise<number[] | undefined> =>
  process.platform === 'linux'
    ? Promise.resolve(linuxLiveGroupMembers(pgid))
    : psLiveGroupMembersAsync(pgid);

/**
 * Options for {@link posixGroupAlive}.
 *
 * @example
 * ```ts
 * import type { GroupProbeOptions } from './launcher.js'; // internal module
 *
 * const opts: GroupProbeOptions = { signal: 'SIGKILL' };
 * ```
 */
export interface GroupProbeOptions {
  /**
   * Signal the probe sends to the group. Default `0`, which only checks. `'SIGKILL'` also
   * kills any member still running; `kill()` probes that way (see {@link posixGroupAlive}).
   */
  readonly signal?: 0 | 'SIGKILL';
  /** Lists live members once the group is known to exist. Default: `/proc` on Linux, else `ps`. */
  readonly liveMembers?: LiveGroupMembers;
  /** Sends the signal. Default `process.kill`. */
  readonly kill?: (pid: number, signal: 0 | 'SIGKILL') => void;
}

/**
 * Whether any process of a POSIX process group is still running. Signalling `-pgid` answers
 * ESRCH once the group is empty. A group that still exists is checked member by member
 * (`/proc` on Linux, `ps` elsewhere), so zombies alone count as gone: Linux and FreeBSD count
 * a zombie as a group member until it is reaped, and an orphan's new parent (PID 1) may reap
 * it late or, in some containers, never. If the members cannot be listed, the signal's answer
 * stands.
 *
 * With `signal: 'SIGKILL'` the probe also kills the group again. One SIGKILL to a group can
 * miss a child that a member is forking at that moment: the parent dies, but the child joins
 * the group after the kernel walked its members and keeps running. Linux makes such a fork
 * fail; macOS documents no such guarantee. The leader is dead after the first kill, so killing
 * again on every probe reaches such children, and theirs.
 *
 * @param pgid - Process group ID (the browser's PID: it leads its own group).
 * @param options - Probe signal and injectable member listing.
 * @returns `false` once no live member is left.
 *
 * @example
 * ```ts
 * import { posixGroupAlive } from './launcher.js'; // internal module
 *
 * if (posixGroupAlive(browser.pid)) console.log('still tearing down');
 * ```
 */
export function posixGroupAlive(pgid: number, options: GroupProbeOptions = {}): boolean {
  const signalled = signalGroup(pgid, options);
  if (signalled !== 'exists') return signalled === 'alive';
  return anyLive((options.liveMembers ?? liveGroupMembers)(pgid));
}

/**
 * Options for {@link posixGroupAliveAsync}: those of {@link posixGroupAlive}, with a member
 * listing that may be asynchronous.
 *
 * @example
 * ```ts
 * import type { AsyncGroupProbeOptions } from './launcher.js'; // internal module
 *
 * const opts: AsyncGroupProbeOptions = { signal: 'SIGKILL', liveMembers: async () => [] };
 * ```
 */
export interface AsyncGroupProbeOptions extends Omit<GroupProbeOptions, 'liveMembers'> {
  /** Lists live members once the group is known to exist. Default: `/proc` on Linux, else `ps`. */
  readonly liveMembers?: (pgid: number) => Promise<number[] | undefined>;
}

/**
 * {@link posixGroupAlive} with a member listing that does not block the event loop (`ps` runs
 * async off Linux). `kill()` polls with it.
 *
 * @param pgid - Process group ID.
 * @param options - Probe signal and injectable member listing.
 * @returns `false` once no live member is left.
 *
 * @example
 * ```ts
 * import { posixGroupAliveAsync } from './launcher.js'; // internal module
 *
 * if (await posixGroupAliveAsync(browser.pid)) console.log('still tearing down');
 * ```
 */
export async function posixGroupAliveAsync(
  pgid: number,
  options: AsyncGroupProbeOptions = {},
): Promise<boolean> {
  const signalled = signalGroup(pgid, options);
  if (signalled !== 'exists') return signalled === 'alive';
  return anyLive(await (options.liveMembers ?? liveGroupMembersAsync)(pgid));
}

/** Sends the probe signal to `-pgid`: `gone` (ESRCH), `alive` (EPERM) or `exists`. */
function signalGroup(
  pgid: number,
  options: Pick<GroupProbeOptions, 'signal' | 'kill'>,
): 'gone' | 'alive' | 'exists' {
  const kill = options.kill ?? ((pid: number, signal: 0 | 'SIGKILL') => process.kill(pid, signal));
  try {
    kill(-pgid, options.signal ?? 0);
  } catch (err) {
    // EPERM: a member exists that we may not signal; it is alive.
    return (err as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'alive';
  }
  return 'exists';
}

/** Whether a member listing of an existing group shows a live member. */
function anyLive(live: number[] | undefined): boolean {
  // Members not listable (`/proc` hidden, `ps` missing, failing or too slow): we cannot tell
  // zombies from live members, so the group existing is the answer. If only zombies are left,
  // the wait runs to its bound and kill() reports a warning; it never hangs.
  if (live === undefined) return true;
  return live.length > 0;
}

/**
 * One row of the Windows process table, as {@link runWindowsProcessScript} reads it.
 *
 * @internal
 * @example
 * ```ts
 * import type { WindowsProcess } from './launcher.js'; // internal module
 *
 * const row: WindowsProcess = { pid: 812, ppid: 4, createdUs: 1_765_000_000_000_000, commandLine: 'chrome.exe' };
 * ```
 */
export interface WindowsProcess {
  readonly pid: number;
  /** The PID of the process that started it, at the time it started; never updated. */
  readonly ppid: number;
  /** Creation time in microseconds since the Unix epoch (0 when Windows does not say). */
  readonly createdUs: number;
  /** `undefined` when Windows does not show it (protected processes). */
  readonly commandLine: string | undefined;
}

/**
 * How far apart (µs) the creation time of a listed process and of the process found under its
 * PID at kill time may be and still count as the same process. Both come from the same kernel
 * value (CIM `CreationDate` has µs precision, `Process.StartTime` 100 ns; both go through the
 * same float conversion, which can be off by 1 µs). A different process would have to get the
 * same PID within 1 ms of the first one's start.
 */
const SAME_PROCESS_TOLERANCE_US = 1_000;

/**
 * The PowerShell that prints every process as compact JSON (PID, parent PID, creation time and
 * command line). Windows PowerShell 5.1 ships with every supported Windows; `Get-CimInstance
 * Win32_Process` is its documented replacement for the deprecated (and on recent Windows
 * removed) `wmic`.
 *
 * The creation time is in µs since the Unix epoch, about 1.8e15 today, below 2^53, so a JSON
 * number carries it. `CreationDate` is local time; the conversion to UTC can be off by an hour
 * for a process started during the hour that a daylight-saving change repeats. Such a process
 * could be missed as a child ({@link windowsBrowserTree}), or not be ended by
 * {@link windowsKillScript} (reported as `reused`); it is never taken for another process.
 *
 * Processes with no threads left are skipped: Windows keeps an exited process in the table
 * while any program holds a handle to it (a "zombie"), and such a process is not running.
 *
 * The output encoding is left alone: setting `[Console]::OutputEncoding` fails in Constrained
 * Language Mode, and the part of a command line that is matched (the profile folder's name,
 * `prism-chromium-XXXXXX`) is ASCII; other characters may come out as `?`.
 */
const WINDOWS_LIST_LINES = [
  // An exited process stays in the table while anyone holds a handle to it, with no threads
  // left: it is not running, so it is not listed.
  '$rows = @(Get-CimInstance -ClassName Win32_Process | Where-Object { $_.ThreadCount -ne 0 } | ForEach-Object {',
  '  $c = $_.CreationDate',
  // Hashtables and integer arithmetic: Constrained Language Mode refuses [pscustomobject]
  // casts (seen on Windows CI) and may refuse [math].
  '  @{ p = $_.ProcessId; pp = $_.ParentProcessId;',
  '    t = $(if ($c) { $v = $c.ToFileTimeUtc() - 116444736000000000; [long](($v - ($v % 10)) / 10) } else { 0 });',
  '    c = $_.CommandLine }',
  '})',
  "'T' + (ConvertTo-Json -InputObject $rows -Compress)",
];

/**
 * Access rights the teardown asks for when it opens a process to end: `PROCESS_TERMINATE |
 * PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE` (0x101001): only what ending a process and
 * waiting for it needs, rather than the full access that `Get-Process` asks for
 * (`$p.Handle`). Windows CI (P0-27n) showed `Get-Process` opening a live sandboxed Chrome
 * renderer with full access, but reporting Chrome's exiting children as gone or exited while
 * they still had threads (P0-27j, P0-27n), so it is no proof that they have left; these
 * handles are waited on until the process object is signalled.
 */
const LIMITED_PROCESS_ACCESS = 1_052_673;

/**
 * The exit code the teardown scripts give a process they end through a handle (`native` and
 * `framework` handles): `0x50524D00`, "PRM" and a zero byte. Chrome ends its own children with
 * small codes (`content::RESULT_CODE_KILLED` is 1), so this one tells a process Prism ended
 * from one that Chrome ended or that exited on its own (P0-38). `Stop-Process`, used under
 * Constrained Language Mode, cannot set a code.
 *
 * @internal
 * @example
 * ```ts
 * import { WINDOWS_KILL_EXIT_CODE } from './launcher.js'; // internal module
 *
 * const endedByPrism = (code: number) => code === WINDOWS_KILL_EXIT_CODE;
 * ```
 */
export const WINDOWS_KILL_EXIT_CODE = 0x50_52_4d_00;

/**
 * The PowerShell lines that define how a teardown script opens, checks, ends and waits for a
 * process with only {@link LIMITED_PROCESS_ACCESS}, from `kernel32` (`OpenProcess`,
 * `GetProcessTimes`, `TerminateProcess`; waits through the handle; `CloseHandle`):
 *
 * - `native`: through the P/Invoke type `$nt` that {@link WINDOWS_SNAPSHOT_LINES} emitted, when
 *   it did;
 * - `framework`: otherwise, in Full Language Mode, through the declarations .NET Framework
 *   itself ships for its `Process` class (`Microsoft.Win32.NativeMethods` in `System.dll`, read
 *   by reflection): nothing is emitted, so the `PRISM_WINDOWS_PROCESS_SNAPSHOT=cim` opt-out
 *   and the profile-listing fallback get the same handles as the native walk.
 *   Windows PowerShell 5.1 always runs on .NET Framework 4.x, whose `System.dll` has kept these
 *   members since 2.0; if they cannot be found, `get-process` is used;
 * - `get-process`: under Constrained Language Mode, which allows neither: `Get-Process` and
 *   `$p.Handle`, which asks for full access. A process it cannot open is not ended, and one it
 *   reports exited may still be exiting (`HasExited` is true once the exit code is set): the
 *   scripts wait for both until they have left (Chrome's job object ends its sandboxed
 *   processes once the browser has gone).
 *
 * Sets `$hk` to the kind. Expects `$nt` (or `$null`). Handles from `Open-Proc` are closed with
 * `Close-Proc`.
 */
const WINDOWS_HANDLE_LINES = [
  '$fx = $null',
  "if ($null -eq $nt -and [string]$ExecutionContext.SessionState.LanguageMode -eq 'FullLanguage') { try {",
  "  $T = [System.Diagnostics.Process].Assembly.GetType('Microsoft.Win32.NativeMethods', $true)",
  '  $fx = @{}',
  "  foreach ($n in @('OpenProcess', 'GetProcessTimes', 'TerminateProcess')) {",
  '    $ms = @($T.GetMethods() | Where-Object { $_.Name -eq $n })',
  "    if ($ms.Count -ne 1) { throw ('NativeMethods.' + $n) }",
  '    $fx[$n] = $ms[0]',
  '  }',
  '} catch { $fx = $null } }',
  "$hk = $(if ($null -ne $nt) { 'native' } elseif ($null -ne $fx) { 'framework' } else { 'get-process' })",
  // A handle, or $null when the process cannot be opened (access denied, or it has gone).
  'function Open-Proc($id) {',
  `  if ($null -ne $nt) { $h = $nt::OpenProcess(${String(LIMITED_PROCESS_ACCESS)}, $false, [int]$id); if ($h -eq [IntPtr]::Zero) { return $null }; return $h }`,
  `  $h = $fx.OpenProcess.Invoke($null, [object[]]@([int]${String(LIMITED_PROCESS_ACCESS)}, $false, [int]$id))`,
  '  if ($null -eq $h) { return $null }',
  '  if ($h.IsInvalid) { $h.Dispose(); return $null }',
  '  return $h',
  '}',
  // The creation time (FILETIME, UTC), or -1.
  'function Get-Born($h) {',
  '  if ($null -ne $nt) { $c = [long]0; $e = [long]0; $x = [long]0; $u = [long]0; if ($nt::GetProcessTimes($h, [ref]$c, [ref]$e, [ref]$x, [ref]$u)) { return $c }; return [long]-1 }',
  '  $a = [object[]]@($h.psobject.BaseObject, [long]0, [long]0, [long]0, [long]0)',
  '  if ($fx.GetProcessTimes.Invoke($null, $a)) { return [long]$a[1] }',
  '  return [long]-1',
  '}',
  'function End-Proc($h) {',
  `  if ($null -ne $nt) { return [bool]$nt::TerminateProcess($h, ${String(WINDOWS_KILL_EXIT_CODE)}) }`,
  `  return [bool]$fx.TerminateProcess.Invoke($null, [object[]]@($h.psobject.BaseObject, [int]${String(WINDOWS_KILL_EXIT_CODE)}))`,
  '}',
  // Whether the process has exited, waiting up to $ms for it.
  'function Test-Ended($h, $ms) {',
  '  if ($null -ne $nt) { return ($nt::WaitForSingleObject($h, [int]$ms) -eq 0) }',
  '  $ev = New-Object System.Threading.ManualResetEvent $false',
  // ownsHandle $false: closing the event's wrapper leaves the process handle open.
  '  try { $ev.SafeWaitHandle = New-Object Microsoft.Win32.SafeHandles.SafeWaitHandle -ArgumentList $h.psobject.BaseObject.DangerousGetHandle(), $false; return $ev.WaitOne([int]$ms) } finally { $ev.Close() }',
  '}',
  'function Close-Proc($h) {',
  '  if ($null -eq $h) { return }',
  '  if ($null -ne $nt) { $null = $nt::CloseHandle($h) } else { $h.psobject.BaseObject.Dispose() }',
  '}',
  // Milliseconds left until $deadline, at least 0.
  'function Get-Left { $ms = [int](($deadline - (Get-Date)).TotalMilliseconds); if ($ms -lt 0) { 0 } else { $ms } }',
];

/**
 * How a teardown script opened the processes it ended (see {@link WINDOWS_HANDLE_LINES}).
 *
 * @internal
 * @example
 * ```ts
 * import type { WindowsHandleKind } from './launcher.js'; // internal module
 *
 * const kind: WindowsHandleKind = 'framework';
 * ```
 */
export type WindowsHandleKind = 'native' | 'framework' | 'get-process';

function handleKind(value: unknown): WindowsHandleKind | undefined {
  return value === 'native' || value === 'framework' || value === 'get-process' ? value : undefined;
}

/**
 * A process to end, as a listing showed it: its PID and creation time, which together say
 * which process it is (a PID alone may have been given to another program since).
 *
 * @internal
 * @example
 * ```ts
 * import type { WindowsKillTarget } from './launcher.js'; // internal module
 *
 * const target: WindowsKillTarget = { pid: 9412, createdUs: 1_765_700_000_123_456 };
 * ```
 */
export interface WindowsKillTarget {
  readonly pid: number;
  readonly createdUs: number;
}

/**
 * What {@link windowsKillScript} did with one target:
 * - `exited`: it was ours, was ended and exited within the wait;
 * - `alive`: it was ours and was ended, but had not exited when the wait ran out;
 * - `gone`: nothing ran under that PID any more;
 * - `reused`: the PID belongs to a process with another creation time; left alone;
 * - `unverified`: the listing had no creation time for it, so it is not ended;
 * - `error: …`: it could not be opened or ended (for example access denied).
 *
 * @internal
 * @example
 * ```ts
 * import type { WindowsKillReport } from './launcher.js'; // internal module
 *
 * const report: WindowsKillReport = { pid: 9412, status: 'exited' };
 * ```
 */
export interface WindowsKillReport {
  readonly pid: number;
  readonly status: string;
}

/**
 * A PowerShell script that ends the given processes, each only if it is still the process the
 * listing showed, then optionally lists the process table again. It is the fallback for when
 * the tree walk does not report (for example because AMSI blocked the walk's emitted
 * P/Invoke), so it emits none.
 *
 * For each target it opens a handle to the process by PID ({@link WINDOWS_HANDLE_LINES}: with
 * only {@link LIMITED_PROCESS_ACCESS} through .NET Framework's own `kernel32` declarations, or,
 * under Constrained Language Mode, with `Get-Process` and `$p.Handle`). Windows cannot give the
 * PID to another process while that handle is open. It compares the creation time read
 * through the handle with the listed one and ends the process through the same handle only
 * when they match (within {@link SAME_PROCESS_TOLERANCE_US}). Then it waits, up to `waitMs` in
 * all, for the ended processes to exit, through their handles; a process that refused to be
 * ended because it was already exiting is waited for too. Targets it could not open, or found
 * gone, are waited for through `Get-CimInstance` until no process with their PID and creation
 * time has threads left (or the wait runs out), since they may still be exiting. Every handle
 * is closed before it prints one line `H…` (the {@link WindowsHandleKind}), one line `K[…]`
 * with `{p, s}` per target ({@link WindowsKillReport}; `terminating` cannot remain), then, when
 * `list` is set, one line `T[…]` with the table (see {@link parseWindowsProcessList}).
 *
 * @param targets - What to end; PIDs and creation times must be safe integers.
 * @param waitMs - How long to wait for the ended processes to exit, in all.
 * @param list - Whether to list the process table afterwards.
 * @returns The script, for `powershell.exe -EncodedCommand`.
 * @throws TypeError for a PID or creation time that is not a safe integer.
 *
 * @internal
 * @example
 * ```ts
 * import { windowsKillScript } from './launcher.js'; // internal module
 *
 * const script = windowsKillScript([{ pid: 9412, createdUs: 1_765_700_000_123_456 }], 2_000, true);
 * ```
 */
export function windowsKillScript(
  targets: readonly WindowsKillTarget[],
  waitMs: number,
  list: boolean,
): string {
  for (const t of targets) {
    if (!Number.isSafeInteger(t.pid) || !Number.isSafeInteger(t.createdUs)) {
      throw new TypeError(`not a process to end: ${JSON.stringify(t)}`);
    }
  }
  if (!Number.isFinite(waitMs)) throw new TypeError(`not a wait: ${String(waitMs)}`);
  const tol = String(SAME_PROCESS_TOLERANCE_US);
  return [
    "$ErrorActionPreference = 'Stop'",
    `$ids = [long[]]@(${targets.map((t) => String(t.pid)).join(',')})`,
    `$times = [long[]]@(${targets.map((t) => String(t.createdUs)).join(',')})`,
    `$deadline = (Get-Date) + [timespan][long]${String(Math.max(0, Math.round(waitMs)) * 10_000)}`,
    // No emitted P/Invoke here: this script is the fallback for when the walk, which emits one,
    // is blocked.
    '$nt = $null',
    ...WINDOWS_HANDLE_LINES,
    '$k = @()',
    '$held = @{}',
    '$hh = @{}',
    'for ($i = 0; $i -lt $ids.Length; $i++) {',
    "  $s = 'gone'",
    '  if ($null -ne $fx) {',
    '    $h = $null',
    '    try {',
    '      $h = Open-Proc $ids[$i]',
    "      if ($null -eq $h) { $s = 'error: OpenProcess failed (access denied, or it exited)' }",
    '      else {',
    '        $c = Get-Born $h',
    "        if ($c -lt 0) { $s = 'error: GetProcessTimes failed' }",
    "        elseif ($times[$i] -le 0) { $s = 'unverified' }",
    '        else {',
    '          $v = $c - 116444736000000000',
    '          $dt = [long](($v - ($v % 10)) / 10) - $times[$i]',
    `          if ($dt -gt ${tol} -or $dt -lt -${tol}) { $s = 'reused' }`,
    "          elseif (Test-Ended $h 0) { $s = 'gone' }",
    "          elseif (End-Proc $h) { $s = 'alive' }",
    // Refused for a process that is already exiting: waited for like the others.
    "          else { $s = 'terminating' }",
    "          if ($s -eq 'alive' -or $s -eq 'terminating') { $hh[$i] = $h; $h = $null }",
    '        }',
    '      }',
    "    } catch { $s = 'error: ' + $_.Exception.Message }",
    '    Close-Proc $h',
    '  } else {',
    '    $p = Get-Process -Id $ids[$i] -ErrorAction SilentlyContinue',
    '    if ($null -ne $p) {',
    '      $pinned = $false',
    '      try {',
    '        $null = $p.Handle',
    '        $pinned = $true',
    '        $v = $p.StartTime.ToFileTimeUtc() - 116444736000000000',
    '        $t = [long](($v - ($v % 10)) / 10)',
    "        if ($times[$i] -le 0) { $s = 'unverified' }",
    `        elseif (($t - $times[$i]) -gt ${tol} -or ($times[$i] - $t) -gt ${tol}) { $s = 'reused' }`,
    "        elseif ($p.HasExited) { $s = 'gone' }",
    "        else { Stop-Process -InputObject $p -Force; $held[$i] = $p; $s = 'alive' }",
    '      } catch {',
    "        $s = 'error: ' + $_.Exception.Message",
    "        if ($pinned) { try { if ($p.HasExited) { $s = 'gone' } } catch {} }",
    '      }',
    '    }',
    '  }',
    '  $k += @{ p = $ids[$i]; s = $s }',
    '}',
    'try {',
    '  foreach ($i in @($hh.Keys)) {',
    "    if (Test-Ended $hh[$i] (Get-Left)) { $k[$i].s = 'exited' }",
    "    elseif ($k[$i].s -eq 'terminating') { $k[$i].s = 'error: TerminateProcess failed, and it did not exit' }",
    '  }',
    '  foreach ($i in @($held.Keys)) {',
    '    $p = $held[$i]',
    '    while (-not $p.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 20 }',
    "    if ($p.HasExited) { $k[$i].s = 'exited' }",
    '  }',
    '} catch {} finally {',
    '  foreach ($i in @($hh.Keys)) { try { Close-Proc $hh[$i] } catch {} }',
    '}',
    // What could not be opened (or looked gone) may still be exiting: wait, up to the deadline,
    // until no process with its PID and creation time has threads left. So may what
    // Get-Process saw exit: .NET Framework's HasExited is true once the exit code is set, while
    // the process may still have threads (Windows CI, P0-27n).
    "$wait = @(for ($i = 0; $i -lt $ids.Length; $i++) { if ($times[$i] -gt 0 -and ($k[$i].s -eq 'gone' -or $k[$i].s -like 'error: *' -or ($hk -eq 'get-process' -and $k[$i].s -eq 'exited'))) { $i } })",
    'while ($wait.Count -gt 0) {',
    "  $f = 'ProcessId=' + (@($wait | ForEach-Object { $ids[$_] }) -join ' OR ProcessId=')",
    '  $live = @{}',
    '  try {',
    '    foreach ($r in @(Get-CimInstance -ClassName Win32_Process -Filter $f)) {',
    '      if ($r.ThreadCount -eq 0 -or -not $r.CreationDate) { continue }',
    '      $v = $r.CreationDate.ToFileTimeUtc() - 116444736000000000',
    '      $live[[long]$r.ProcessId] = [long](($v - ($v % 10)) / 10)',
    '    }',
    '  } catch { break }',
    `  $still = @($wait | Where-Object { $t = $live[$ids[$_]]; $null -ne $t -and ($t - $times[$_]) -le ${tol} -and ($times[$_] - $t) -le ${tol} })`,
    "  foreach ($i in $wait) { if ($still -notcontains $i -and $k[$i].s -like 'error: *') { $k[$i].s = 'gone' } }",
    '  $wait = $still',
    '  if ($wait.Count -eq 0 -or (Get-Date) -ge $deadline) { break }',
    '  Start-Sleep -Milliseconds 50',
    '}',
    "'H' + $hk",
    "'K' + (ConvertTo-Json -InputObject @($k) -Compress)",
    ...(list ? WINDOWS_LIST_LINES : []),
  ].join('\n');
}

/**
 * Parses a process table as {@link windowsKillScript} prints it after `T`: a JSON array of
 * `{p, pp, t, c}`, or a single object for one row (`ConvertTo-Json` may unwrap one-element
 * arrays). Rows without a numeric PID are skipped.
 *
 * @param output - The JSON.
 * @returns The processes, or `undefined` when the output is not that JSON.
 *
 * @internal
 * @example
 * ```ts
 * import { parseWindowsProcessList } from './launcher.js'; // internal module
 *
 * parseWindowsProcessList('[{"p":812,"pp":4,"t":0,"c":"chrome.exe"}]');
 * // [{ pid: 812, ppid: 4, createdUs: 0, commandLine: 'chrome.exe' }]
 * ```
 */
export function parseWindowsProcessList(output: string): WindowsProcess[] | undefined {
  const rows = parseJsonRows(output);
  if (rows === undefined) return undefined;
  const processes: WindowsProcess[] = [];
  for (const { p, pp, t, c } of rows) {
    if (typeof p !== 'number' || !Number.isInteger(p)) continue;
    processes.push({
      pid: p,
      ppid: typeof pp === 'number' ? pp : -1,
      createdUs: typeof t === 'number' ? t : 0,
      commandLine: typeof c === 'string' ? c : undefined,
    });
  }
  return processes;
}

/** A JSON array of objects, or one object; `undefined` for anything else. */
function parseJsonRows(output: string): Record<string, unknown>[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.replace(/^\uFEFF/, '').trim());
  } catch {
    return undefined;
  }
  const rows: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  if (rows.some((row) => typeof row !== 'object' || row === null)) return undefined;
  return rows as Record<string, unknown>[];
}

/**
 * Parses what {@link windowsKillScript} printed: the `H` line (how it opened processes), the
 * `K` line (what it did with each target) and the `T` line (the process table). Each is
 * `undefined` when missing or not that JSON (the script failed before printing it).
 *
 * @param output - What PowerShell printed.
 * @returns The kill reports and the table.
 *
 * @internal
 * @example
 * ```ts
 * import { parseWindowsKillOutput } from './launcher.js'; // internal module
 *
 * parseWindowsKillOutput('K[{"p":9412,"s":"exited"}]\r\nT[]\r\n');
 * // { killed: [{ pid: 9412, status: 'exited' }], processes: [] }
 * ```
 */
export function parseWindowsKillOutput(output: string): {
  readonly killed: WindowsKillReport[] | undefined;
  readonly processes: WindowsProcess[] | undefined;
  /** How the processes were opened (the `H` line), when the script said. */
  readonly handles?: WindowsHandleKind;
} {
  let killed: WindowsKillReport[] | undefined;
  let processes: WindowsProcess[] | undefined;
  let handles: WindowsHandleKind | undefined;
  for (const line of output.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (line.startsWith('H')) {
      handles = handleKind(line.slice(1).trim());
    } else if (line.startsWith('K')) {
      const rows = parseJsonRows(line.slice(1));
      killed = rows?.flatMap(({ p, s }) =>
        typeof p === 'number' && typeof s === 'string' ? [{ pid: p, status: s }] : [],
      );
    } else if (line.startsWith('T')) {
      processes = parseWindowsProcessList(line.slice(1));
    }
  }
  return { killed, processes, ...(handles === undefined ? {} : { handles }) };
}

/**
 * What a command run by {@link RunCommandAsync} printed, and why it failed if it did.
 *
 * @internal
 * @example
 * ```ts
 * import type { CommandOutput } from './launcher.js'; // internal module
 *
 * const out: CommandOutput = { stdout: '', stderr: 'Access denied', error: 'exited with 1' };
 * ```
 */
export interface CommandOutput {
  readonly stdout: string;
  /** The last 2000 characters of stderr. */
  readonly stderr: string;
  /** Set when the command could not be run, exited with another code than 0, or timed out. */
  readonly error?: string;
}

/**
 * Runs a command without blocking, with stdin closed, and resolves (never rejects) with what it
 * printed. Injectable so the Windows teardown can be tested anywhere.
 *
 * @internal
 * @example
 * ```ts
 * import type { RunCommandAsync } from './launcher.js'; // internal module
 *
 * const fake: RunCommandAsync = () => Promise.resolve({ stdout: 'K[]\nT[]', stderr: '' });
 * ```
 */
export type RunCommandAsync = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<CommandOutput>;

/** Longest stdout {@link runCommandAsync} keeps; a process table is well below 1 MB. */
const MAX_COMMAND_OUTPUT = 32 * 1024 * 1024;

/**
 * The default {@link RunCommandAsync}. stdin is closed (`'ignore'`): Windows PowerShell can wait
 * for an open stdin pipe to end before it exits, which `execFile` would leave open. A command
 * still running at `timeoutMs` is killed and reported as timed out, without waiting for it.
 *
 * @internal
 * @example
 * ```ts
 * import { runCommandAsync } from './launcher.js'; // internal module
 *
 * const { stdout, error } = await runCommandAsync(process.execPath, ['-v'], 5_000);
 * ```
 */
export const runCommandAsync: RunCommandAsync = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child: ChildProcess;
    try {
      child = spawn(file, [...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ stdout, stderr, error: (err as Error).message });
      return;
    }
    let settled = false;
    // Events arrive asynchronously, so `timer` is set before `finish` can run.
    const finish = (error?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(error === undefined ? { stdout, stderr } : { stdout, stderr, error });
    };
    const stop = (error: string): void => {
      child.kill();
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(error);
    };
    const timer = setTimeout(() => stop(`timed out after ${String(timeoutMs)} ms`), timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > MAX_COMMAND_OUTPUT) stop('printed more than 32 MB');
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.once('error', (err) => finish(err.message));
    child.once('close', (code, signal) => {
      finish(code === 0 ? undefined : `exited with ${String(code ?? signal)}`);
    });
  });

/**
 * How long the first PowerShell run of a teardown may take. Windows CI logged a cold start
 * (PowerShell plus the first CIM query, while tests ran) of 14.4 s; warm runs took 0.6–0.9 s.
 */
export const WINDOWS_FIRST_LIST_TIMEOUT_MS = 20_000;

/** How long a later PowerShell run of a teardown may take, besides its wait for exits. */
export const WINDOWS_LIST_TIMEOUT_MS = 5_000;

/**
 * How long the teardown's blocking tree walk ({@link runWindowsTreeKillSync}) may take: a
 * PowerShell start, a few native snapshots and up to 2 s of waiting for exits.
 */
export const WINDOWS_TREE_WALK_TIMEOUT_MS = 5_000;

/**
 * Hard cap, from the start of the teardown (before the tree walk), on the PowerShell runs
 * after it: the walk after a clean exit, and the listings when a walk failed. None starts,
 * and none runs, past it. Chosen
 * so that a forced close (8 s here) plus the driver's `Browser.close` (2 s) and grace (2 s)
 * stays well inside short test timeouts (the runner bounds fixture teardown by the test's
 * timeout). A cold PowerShell start can take longer (14.4 s logged on CI); the listing then
 * fails and `kill()` says so (`cleared: false`). `PRISM_DEBUG_WINDOWS_CLOSE=1` lifts it to the
 * wait bound + {@link WINDOWS_FIRST_LIST_TIMEOUT_MS}.
 */
export const WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS = 8_000;

/** How long one PowerShell run waits for the processes it ended to exit, at most and at least. */
const WINDOWS_KILL_EXIT_WAIT_MS = 2_000;
const WINDOWS_KILL_MIN_EXIT_WAIT_MS = 500;

/** A program in `System32` by its full path, so one earlier on PATH is not run. */
function windowsSystemTool(
  env: Readonly<Record<string, string | undefined>>,
  relative: string,
): string {
  const root = env['SystemRoot'] ?? env['SYSTEMROOT'] ?? 'C:\\Windows';
  return `${root}\\System32\\${relative}`;
}

/**
 * Options for {@link runWindowsProcessScript}.
 *
 * @internal
 * @example
 * ```ts
 * import type { WindowsScriptOptions } from './launcher.js'; // internal module
 *
 * const opts: WindowsScriptOptions = { list: true, timeoutMs: 30_000 };
 * ```
 */
export interface WindowsScriptOptions {
  /** What to end ({@link windowsKillScript}). Default none. */
  readonly targets?: readonly WindowsKillTarget[];
  /** How long to wait for the ended processes to exit. Default 0. */
  readonly waitMs?: number;
  /** Whether to list the process table afterwards. */
  readonly list: boolean;
  /** Runs PowerShell; tests pass fakes. Default {@link runCommandAsync}. */
  readonly run?: RunCommandAsync;
  /** Environment, for `SystemRoot`. Default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
  readonly now?: () => number;
}

/**
 * What one PowerShell run did and saw, and why it failed if it did; always how long it took.
 *
 * @internal
 * @example
 * ```ts
 * import type { WindowsScriptResult } from './launcher.js'; // internal module
 *
 * const r: WindowsScriptResult = { killed: [], processes: [], elapsedMs: 640 };
 * ```
 */
export interface WindowsScriptResult {
  /** One report per target; `undefined` when the script printed none. */
  readonly killed: readonly WindowsKillReport[] | undefined;
  /** The table, when asked for and read. */
  readonly processes: WindowsProcess[] | undefined;
  /** How the script opened the processes it ended, when it said. */
  readonly handles?: WindowsHandleKind;
  /** Set when the table (or, with targets, the kill report) is missing: why, how long, stderr. */
  readonly failure?: string;
  readonly elapsedMs: number;
}

/**
 * Runs {@link windowsKillScript} with Windows PowerShell (by its full path, script passed with
 * `-EncodedCommand` so no quoting applies, stdin closed). Node has no API for either part.
 *
 * @param options - Targets, wait, whether to list, runner, environment, timeout and clock.
 * @returns What the script did and the table, or why they are missing.
 *
 * @internal
 * @example
 * ```ts
 * import { runWindowsProcessScript } from './launcher.js'; // internal module
 *
 * const { processes, failure } = await runWindowsProcessScript({ list: true, timeoutMs: 20_000 });
 * ```
 */
export async function runWindowsProcessScript(
  options: WindowsScriptOptions,
): Promise<WindowsScriptResult> {
  const targets = options.targets ?? [];
  const run = options.run ?? runCommandAsync;
  const now = options.now ?? monotonicNow;
  const started = now();
  const script = windowsKillScript(targets, options.waitMs ?? 0, options.list);
  const out = await run(
    windowsSystemTool(options.env ?? process.env, 'WindowsPowerShell\\v1.0\\powershell.exe'),
    powershellArgs(script),
    options.timeoutMs,
  );
  const elapsedMs = Math.round(now() - started);
  const { killed, processes, handles } = parseWindowsKillOutput(out.stdout);
  const kind = handles === undefined ? {} : { handles };
  const missing =
    (options.list && processes === undefined) || (targets.length > 0 && killed === undefined);
  if (!missing) return { killed, processes, ...kind, elapsedMs };
  const why =
    out.error ??
    `printed something other than expected (${JSON.stringify(out.stdout.trim().slice(0, 120))})`;
  const tail = out.stderr.trim().replace(/\s+/g, ' ').slice(-300);
  const what = options.list ? 'Get-CimInstance Win32_Process' : 'ending processes';
  return {
    killed,
    processes,
    ...kind,
    elapsedMs,
    failure: `Windows PowerShell (${what}) ${why}, after ${String(elapsedMs)} ms${tail === '' ? '' : `; stderr: ${tail}`}`,
  };
}

/**
 * A process listing, or why there is none; both say how long it took.
 *
 * @internal
 * @example
 * ```ts
 * import type { WindowsListing } from './launcher.js'; // internal module
 *
 * const listing: WindowsListing = { processes: [], elapsedMs: 640 };
 * ```
 */
export type WindowsListing =
  | { readonly processes: WindowsProcess[]; readonly elapsedMs: number; readonly failure?: never }
  | { readonly processes: undefined; readonly elapsedMs: number; readonly failure: string };

/**
 * Every process on this Windows machine with its parent, creation time and command line
 * ({@link runWindowsProcessScript} without targets).
 *
 * @param options - Runner, environment, timeout (default {@link WINDOWS_FIRST_LIST_TIMEOUT_MS},
 *   since a lone listing usually starts PowerShell cold) and clock.
 * @returns The process table, or why it could not be read.
 *
 * @internal
 * @example
 * ```ts
 * import { listWindowsProcesses } from './launcher.js'; // internal module
 *
 * const { processes, failure } = await listWindowsProcesses();
 * ```
 */
export async function listWindowsProcesses(
  options: Partial<Omit<WindowsScriptOptions, 'targets' | 'waitMs' | 'list'>> = {},
): Promise<WindowsListing> {
  const result = await runWindowsProcessScript({
    ...options,
    list: true,
    timeoutMs: options.timeoutMs ?? WINDOWS_FIRST_LIST_TIMEOUT_MS,
  });
  if (result.processes !== undefined) {
    return { processes: result.processes, elapsedMs: result.elapsedMs };
  }
  return {
    processes: undefined,
    elapsedMs: result.elapsedMs,
    failure: result.failure ?? 'Windows PowerShell printed no process list',
  };
}

/**
 * The rows of a launched browser's process tree in a Windows process table: every process
 * whose command line names the browser's temporary profile folder, and every process started
 * by one of those (transitively). Ordered as in the table.
 *
 * Why the profile folder: Windows has no process groups, and a child's parent PID is never
 * updated, so once the browser has exited its children are no longer reachable from it
 * (`taskkill /T` then finds nothing). Chrome passes `--user-data-dir` to every child process it
 * starts (renderers, GPU, utility, the crash handler), so the folder, whose name `mkdtemp` made
 * unique, finds them with or without their parent. The folder is matched by its last segment
 * (`prism-chromium-XXXXXX`), case-insensitively and between path separators, quotes, spaces or
 * the end, because Chrome may pass the long form of a path given in 8.3 form (`RUNNER~1`).
 *
 * A child found only through its parent PID must have a known creation time no earlier than
 * that parent's (also known), so a process whose parent PID was reused by one of ours is not
 * taken for its child; one without a creation time (Windows gives none for a few system
 * processes) is never taken through its parent.
 *
 * @param table - The process table ({@link listWindowsProcesses}).
 * @param userDataDir - The browser's profile folder.
 * @returns The rows of the tree, the browser's included while it runs.
 *
 * @internal
 * @example
 * ```ts
 * import { windowsBrowserTreeRows } from './launcher.js'; // internal module
 *
 * windowsBrowserTreeRows(table, 'C:\\Temp\\prism-chromium-abc123').map((row) => row.pid);
 * ```
 */
export function windowsBrowserTreeRows(
  table: readonly WindowsProcess[],
  userDataDir: string,
): WindowsProcess[] {
  const name = userDataDir
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop()
    ?.toLowerCase();
  if (name === undefined || name === '') return [];
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`[\\\\/]${escaped}(?=$|[\\\\/"'\\s])`, 'i');
  const created = new Map<number, number>();
  for (const row of table) {
    if (row.commandLine !== undefined && pattern.test(row.commandLine)) {
      created.set(row.pid, row.createdUs);
    }
  }
  // Add children until nothing changes; a table holds a few hundred rows.
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of table) {
      if (created.has(row.pid)) continue;
      const parentCreated = created.get(row.ppid);
      if (
        parentCreated !== undefined &&
        parentCreated > 0 &&
        row.createdUs > 0 &&
        row.createdUs >= parentCreated
      ) {
        created.set(row.pid, row.createdUs);
        grew = true;
      }
    }
  }
  return table.filter((row) => created.has(row.pid));
}

/**
 * The PIDs of {@link windowsBrowserTreeRows}.
 *
 * @param table - The process table ({@link listWindowsProcesses}).
 * @param userDataDir - The browser's profile folder.
 * @returns PIDs of the tree, the browser included while it runs.
 *
 * @internal
 * @example
 * ```ts
 * import { windowsBrowserTree } from './launcher.js'; // internal module
 *
 * windowsBrowserTree(table, 'C:\\Temp\\prism-chromium-abc123'); // [9400, 9412, 9420]
 * ```
 */
export function windowsBrowserTree(
  table: readonly WindowsProcess[],
  userDataDir: string,
): number[] {
  return windowsBrowserTreeRows(table, userDataDir).map((row) => row.pid);
}

/**
 * How far apart, at most, Node's wall clock and the kernel's process creation times may be
 * read. Windows stamps a process's creation with the coarse system time (one timer tick,
 * 15.6 ms by default, behind the precise time); Node's `Date.now()` may be precise. Used to widen
 * the window in which the browser's PID is taken to be the browser's, both ways.
 */
export const WINDOWS_CLOCK_SLACK_MS = 50;

/**
 * How far (ms) the wall clock may drift from the monotonic one between a browser's launch and
 * its teardown before the teardown stops trusting the walk's creation-time window alone.
 */
export const WINDOWS_CLOCK_STEP_MS = 1_000;

/** How many kill passes one tree walk makes, at most, before its last snapshot. */
const WINDOWS_WALK_ROUNDS = 3;

/** How long one tree walk waits, in all, for what it ended to exit. */
const WINDOWS_WALK_EXIT_WAIT_MS = 2_000;

/**
 * What a creation-time-checked tree walk ({@link windowsTreeKillScript}) should end: the
 * processes started by the browser with PID `browserPid`, and theirs, transitively.
 *
 * @internal
 * @example
 * ```ts
 * import type { WindowsTreeWalkRequest } from './launcher.js'; // internal module
 *
 * const req: WindowsTreeWalkRequest = { browserPid: 9400, notBeforeUs: 1_765_700_000_000_000, waitMs: 2_000 };
 * ```
 */
export interface WindowsTreeWalkRequest {
  readonly browserPid: number;
  /**
   * µs since the Unix epoch, no later than the browser's creation: a process whose recorded
   * parent is `browserPid` but that was created earlier was started by an earlier owner of
   * that PID, and is left alone. When the walk finds the browser still running, its own
   * creation time replaces this.
   */
  readonly notBeforeUs: number;
  /**
   * µs since the Unix epoch, no earlier than the browser's exit: set when Node has already
   * seen the browser exit (and may have released its PID), so a process created later under
   * that parent PID is not the browser's. Leave it out only while Node holds the browser's
   * handle for the whole walk (a blocking run), so the PID cannot change hands.
   */
  readonly notAfterUs?: number;
  /** How long to wait, in all, for the ended processes to exit. */
  readonly waitMs: number;
  /**
   * More browsers to end in the same run, each with its own window (the process-exit hook
   * ends every live browser in one PowerShell run).
   */
  readonly others?: readonly WindowsTreeRoot[];
  /**
   * Read the process table with `Get-CimInstance` only, not the native call (see
   * {@link WINDOWS_SNAPSHOT_ENV}).
   */
  readonly forceCim?: boolean;
}

/**
 * One browser of a tree walk: its PID and the window in which that PID was its (see
 * {@link WindowsTreeWalkRequest}).
 *
 * @internal
 * @example
 * ```ts
 * import type { WindowsTreeRoot } from './launcher.js'; // internal module
 *
 * const root: WindowsTreeRoot = { pid: 9400, notBeforeUs: 1_765_700_000_000_000 };
 * ```
 */
export interface WindowsTreeRoot {
  readonly pid: number;
  readonly notBeforeUs: number;
  readonly notAfterUs?: number;
}

/**
 * Set to `cim` (any case, surrounding whitespace ignored) to have the Windows tree walk emit
 * no P/Invoke method: it then reads the process table with `Get-CimInstance Win32_Process`
 * instead of `NtQuerySystemInformation`, and opens processes through .NET Framework's own
 * `kernel32` declarations instead of emitted ones (see {@link WINDOWS_HANDLE_LINES}). For
 * machines where antivirus or EDR software flags or blocks the emitted pattern; slower,
 * especially when WMI starts cold, and followed by a listing by profile folder. `native` or
 * empty means the default; any other value is ignored with a warning
 * ({@link WINDOWS_SNAPSHOT_WARNING_CODE}).
 */
export const WINDOWS_SNAPSHOT_ENV = 'PRISM_WINDOWS_PROCESS_SNAPSHOT';

/** Code of the Node warning for an unknown {@link WINDOWS_SNAPSHOT_ENV} value. */
export const WINDOWS_SNAPSHOT_WARNING_CODE = 'PRISM_WINDOWS_PROCESS_SNAPSHOT';

/**
 * Reads {@link WINDOWS_SNAPSHOT_ENV}: whether to force the CIM snapshot, and a warning for a
 * value that is neither `cim` nor `native` (nor empty), which is ignored.
 *
 * @param value - The variable's value.
 * @returns `forceCim`, and `warning` when the value is not known.
 *
 * @internal
 * @example
 * ```ts
 * import { windowsSnapshotOptOut } from './launcher.js'; // internal module
 *
 * windowsSnapshotOptOut(' CIM '); // { forceCim: true }
 * windowsSnapshotOptOut('wmi'); // { forceCim: false, warning: '...' }
 * ```
 */
export function windowsSnapshotOptOut(value: string | undefined): {
  readonly forceCim: boolean;
  readonly warning?: string;
} {
  const v = (value ?? '').trim().toLowerCase();
  if (v === 'cim') return { forceCim: true };
  if (v === '' || v === 'native') return { forceCim: false };
  return {
    forceCim: false,
    warning: `${WINDOWS_SNAPSHOT_ENV}=${JSON.stringify(value)} is not a known value (use cim, or native for the default); it is ignored and the native snapshot is used.`,
  };
}

let snapshotWarned = false;

/** {@link windowsSnapshotOptOut} of the environment; warns once per process for an unknown value. */
function snapshotOptOutFromEnv(warn: boolean): boolean {
  const { forceCim, warning } = windowsSnapshotOptOut(process.env[WINDOWS_SNAPSHOT_ENV]);
  if (warning !== undefined && warn && !snapshotWarned) {
    snapshotWarned = true;
    process.emitWarning(warning, { code: WINDOWS_SNAPSHOT_WARNING_CODE });
  }
  return forceCim;
}

/**
 * What a tree walk did, and what its last snapshot still showed.
 *
 * @internal
 * @example
 * ```ts
 * import type { WindowsTreeWalkResult } from './launcher.js'; // internal module
 *
 * const r: WindowsTreeWalkResult = { snapshot: 'native', browser: 'exited', killed: [], remaining: [], elapsedMs: 310 };
 * ```
 */
export interface WindowsTreeWalkResult {
  /** How the process table was read: `native` (one system call) or `cim` (fallback). */
  readonly snapshot?: 'native' | 'cim';
  /** How the walk opened the processes it ended ({@link WindowsHandleKind}). */
  readonly handles?: WindowsHandleKind;
  /**
   * What the walk did with the (first) browser itself ({@link WindowsKillReport} statuses), or
   * `skipped` for a browser given with `notAfterUs`, which the walk does not look at.
   */
  readonly browser?: string;
  /** What the walk did with each browser, in request order. */
  readonly browsers?: readonly WindowsKillReport[];
  /** One report per process of the tree that the walk tried to end. */
  readonly killed: readonly WindowsKillReport[];
  /** PIDs of the tree alive in the walk's last snapshot; empty when nothing was left. */
  readonly remaining: readonly number[];
  /**
   * When the walk's first snapshot had been taken (µs since the Unix epoch, wall clock): a
   * process that had exited by then is not in it, so the walk neither reports nor ends it.
   */
  readonly firstSnapshotUs?: number;
  /** Set when the walk did not report (it could not run, failed, or timed out): why. */
  readonly failure?: string;
  readonly elapsedMs: number;
}

/**
 * The PowerShell lines that define `Get-Snap`: every process with its PID, parent PID and
 * creation time (µs since the Unix epoch, 0 when unknown), as `{p, pp, t}` rows.
 *
 * Native first: one `NtQuerySystemInformation(SystemProcessInformation)` call through a
 * P/Invoke method emitted at run time (`DefinePInvokeMethod`, no compiler, unlike `Add-Type`),
 * which reads the kernel's process list in a few milliseconds. The record layout (creation
 * time at byte 32; PID and parent PID at 80 and 88 in a 64-bit process, 68 and 72 in a 32-bit
 * one) has been stable since Windows Vista. Rows with no threads (offset 4) are skipped: Windows
 * keeps an exited process in the table while anyone holds a handle to it, and it is not
 * running. Where that cannot be set up (Constrained Language
 * Mode), `Get-CimInstance Win32_Process`, which is slow when WMI starts cold.
 */
const WINDOWS_SNAPSHOT_LINES = [
  '$nt = $null',
  'if (-not $forceCim) { try {',
  "  $ab = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object System.Reflection.AssemblyName 'PrismSnap'), [System.Reflection.Emit.AssemblyBuilderAccess]::Run)",
  "  $tb = $ab.DefineDynamicModule('PrismSnap').DefineType('PrismSnap.Nt', [System.Reflection.TypeAttributes]'Public, Class, Abstract, Sealed')",
  '  $L = [long].MakeByRefType()',
  '  foreach ($f in @(',
  "    @('NtQuerySystemInformation', 'ntdll.dll', [int], [Type[]]@([int], [IntPtr], [int], [int].MakeByRefType())),",
  "    @('OpenProcess', 'kernel32.dll', [IntPtr], [Type[]]@([int], [bool], [int])),",
  "    @('GetProcessTimes', 'kernel32.dll', [bool], [Type[]]@([IntPtr], $L, $L, $L, $L)),",
  "    @('TerminateProcess', 'kernel32.dll', [bool], [Type[]]@([IntPtr], [int])),",
  "    @('WaitForSingleObject', 'kernel32.dll', [int], [Type[]]@([IntPtr], [int])),",
  "    @('CloseHandle', 'kernel32.dll', [bool], [Type[]]@([IntPtr])))) {",
  "    $m = $tb.DefinePInvokeMethod($f[0], $f[1], [System.Reflection.MethodAttributes]'Public, Static, PinvokeImpl', [System.Reflection.CallingConventions]::Standard, $f[2], $f[3], [System.Runtime.InteropServices.CallingConvention]::Winapi, [System.Runtime.InteropServices.CharSet]::Unicode)",
  '    $m.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)',
  '  }',
  '  $nt = $tb.CreateType()',
  '} catch { $nt = $null } }',
  // µs since the Unix epoch, by integer arithmetic (no [math], which Constrained Language Mode
  // may refuse).
  'function Get-Us($d) { $v = $d.ToFileTimeUtc() - 116444736000000000; [long](($v - ($v % 10)) / 10) }',
  'function Get-Snap {',
  '  if ($null -eq $nt) {',
  '    foreach ($r in @(Get-CimInstance -ClassName Win32_Process)) {',
  '      if ($r.ThreadCount -eq 0) { continue }',
  '      $c = $r.CreationDate',
  '      @{ p = [long]$r.ProcessId; pp = [long]$r.ParentProcessId; t = $(if ($c) { Get-Us $c } else { [long]0 }) }',
  '    }',
  '    return',
  '  }',
  '  $size = 1048576',
  '  while ($true) {',
  '    $buf = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($size)',
  '    try {',
  '      $len = 0',
  '      $st = $nt::NtQuerySystemInformation(5, $buf, $size, [ref]$len)',
  '      if ($st -eq -1073741820) { $size = [math]::Max($size * 2, $len + 65536); continue }',
  "      if ($st -ne 0) { throw ('NtQuerySystemInformation returned 0x{0:X8}' -f $st) }",
  '      $pidAt = $(if ([IntPtr]::Size -eq 8) { 80 } else { 68 })',
  '      $ppidAt = $(if ([IntPtr]::Size -eq 8) { 88 } else { 72 })',
  '      $rows = New-Object System.Collections.Generic.List[object]',
  '      $off = 0',
  '      while ($true) {',
  '        $ft = [System.Runtime.InteropServices.Marshal]::ReadInt64($buf, $off + 32)',
  '        if ([System.Runtime.InteropServices.Marshal]::ReadInt32($buf, $off + 4) -gt 0) {',
  '        $rows.Add(@{',
  '          p = [System.Runtime.InteropServices.Marshal]::ReadIntPtr($buf, $off + $pidAt).ToInt64()',
  '          pp = [System.Runtime.InteropServices.Marshal]::ReadIntPtr($buf, $off + $ppidAt).ToInt64()',
  '          t = $(if ($ft -gt 116444736000000000) { $v = $ft - 116444736000000000; [long](($v - ($v % 10)) / 10) } else { [long]0 }) })',
  '        }',
  '        $next = [System.Runtime.InteropServices.Marshal]::ReadInt32($buf, $off)',
  '        if ($next -le 0) { break }',
  '        $off += $next',
  '      }',
  '      return $rows.ToArray()',
  '    } finally { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($buf) }',
  '  }',
  '}',
];

/**
 * The PowerShell lines that define `Get-Tree($rows)`: the rows of a snapshot that belong to
 * the trees of the browsers in `$roots` (PID → `@(low, high)`, µs; `high` 0 for none). A row
 * belongs if its recorded parent is a browser's PID and it was created within that browser's
 * window, or if its parent is a row already taken (so alive in the same snapshot) and it was
 * created no earlier than that parent (a PID is not reused while its process runs). Browsers
 * themselves and rows with an unknown creation time are never taken.
 */
const WINDOWS_TREE_LINES = [
  'function Get-Tree($rows) {',
  '  $born = @{}',
  '  foreach ($r in $rows) {',
  '    if ($r.t -gt 0 -and $null -ne $roots[$r.pp] -and $null -eq $roots[$r.p]) {',
  '      $w = $roots[$r.pp]',
  '      if ($r.t -ge $w[0] -and ($w[1] -le 0 -or $r.t -le $w[1])) { $born[$r.p] = $r.t }',
  '    }',
  '  }',
  '  do {',
  '    $grew = $false',
  '    foreach ($r in $rows) {',
  '      if ($r.t -gt 0 -and $null -eq $roots[$r.p] -and $null -eq $born[$r.p] -and $null -ne $born[$r.pp] -and $r.t -ge $born[$r.pp]) { $born[$r.p] = $r.t; $grew = $true }',
  '    }',
  '  } while ($grew)',
  '  foreach ($r in $rows) { if ($null -ne $born[$r.p]) { $r } }',
  '}',
];

/** The roots of a walk request, checked: PIDs and bounds must be safe integers. */
function treeRoots(req: WindowsTreeWalkRequest): WindowsTreeRoot[] {
  const roots: WindowsTreeRoot[] = [
    {
      pid: req.browserPid,
      notBeforeUs: req.notBeforeUs,
      ...(req.notAfterUs === undefined ? {} : { notAfterUs: req.notAfterUs }),
    },
    ...(req.others ?? []),
  ];
  for (const r of roots) {
    for (const n of [r.pid, r.notBeforeUs, r.notAfterUs ?? 0]) {
      if (!Number.isSafeInteger(n)) throw new TypeError(`not a tree to walk: ${JSON.stringify(r)}`);
    }
  }
  return roots;
}

/** PowerShell lines that set `$roots` (and `$order`) for {@link WINDOWS_TREE_LINES}. */
function rootLines(roots: readonly WindowsTreeRoot[]): string[] {
  return [
    '$roots = @{}',
    ...roots.map(
      (r) =>
        `$roots[[long]${String(r.pid)}] = @([long]${String(r.notBeforeUs)}, [long]${String(r.notAfterUs ?? 0)})`,
    ),
    `$order = @(${roots.map((r) => `[long]${String(r.pid)}`).join(', ')})`,
  ];
}

/**
 * A PowerShell script that runs only `Get-Tree` ({@link WINDOWS_TREE_LINES}, the selection
 * that {@link windowsTreeKillScript} uses) on the given rows and prints `S[…]`, the PIDs it
 * took. Ends nothing; lets Windows tests check the real selection on fixture rows.
 *
 * @param req - The browser and its window, as for the walk.
 * @param rows - The snapshot to select from.
 * @returns The script.
 *
 * @internal
 * @example
 * ```ts
 * import { windowsTreeSelectionScript } from './launcher.js'; // internal module
 *
 * windowsTreeSelectionScript({ browserPid: 9400, notBeforeUs: 100, waitMs: 0 }, [{ pid: 9412, ppid: 9400, createdUs: 200, commandLine: undefined }]);
 * ```
 */
export function windowsTreeSelectionScript(
  req: WindowsTreeWalkRequest,
  rows: readonly WindowsProcess[],
): string {
  for (const r of rows) {
    for (const n of [r.pid, r.ppid, r.createdUs]) {
      if (!Number.isSafeInteger(n)) throw new TypeError(`not a row: ${JSON.stringify(r)}`);
    }
  }
  return [
    "$ErrorActionPreference = 'Stop'",
    ...rootLines(treeRoots(req)),
    ...WINDOWS_TREE_LINES,
    `$rows = @(${rows
      .map(
        (r) =>
          `@{ p = [long]${String(r.pid)}; pp = [long]${String(r.ppid)}; t = [long]${String(r.createdUs)} }`,
      )
      .join(', ')})`,
    "'S' + (ConvertTo-Json -InputObject @(@(Get-Tree $rows) | ForEach-Object { $_.p }) -Compress)",
  ].join('\n');
}

/**
 * A PowerShell script that ends a browser's process tree, choosing the processes by a
 * creation-time-checked walk instead of `taskkill /T`'s bare parent PIDs, and reports what its
 * last snapshot still shows. It can end several browsers' trees at once (`others`).
 *
 * 1. For each browser without `notAfterUs`, it opens the browser by its PID, takes its
 *    creation time (which then bounds its children from below) and ends it through that
 *    handle, first, so it cannot start new children or restart killed ones. A browser whose
 *    creation time is before its window is reported `unverified` and not ended.
 * 2. It snapshots the process table ({@link WINDOWS_SNAPSHOT_LINES}) and selects the trees
 *    ({@link WINDOWS_TREE_LINES}): a child of a browser's PID created within
 *    `[notBeforeUs, notAfterUs]` (that PID was the browser's then), or a child of a selected
 *    process alive in the same snapshot created no earlier than it. A process of an earlier
 *    owner of the browser's PID, created before the browser, is left alone; that is what
 *    `taskkill /T` cannot promise.
 * 3. It ends each selected process through a handle whose creation time matched the snapshot,
 *    opened with only {@link LIMITED_PROCESS_ACCESS} ({@link WINDOWS_HANDLE_LINES}: the emitted
 *    `kernel32` calls, or .NET Framework's own when the snapshot is CIM; `Get-Process` under
 *    Constrained Language Mode). It waits for them (`waitMs` in all, with the browsers), also
 *    for a process that refused to be ended because it was already exiting, and closes their
 *    handles. A process it could not open, or found gone, is waited for by snapshotting again
 *    until no row has its PID and creation time (or the wait runs out), since it may still be
 *    exiting; one that could not be opened and has left by then is reported `gone`. Then it
 *    snapshots again, up to {@link WINDOWS_WALK_ROUNDS} passes; a process started meanwhile is
 *    caught by the next pass. A process a pass ended keeps its report: a later pass that still
 *    lists it (its wait ran out, or the snapshot still counts its threads) does not open it
 *    again but waits for it by snapshot, and it is reported `exited` once a snapshot no longer
 *    shows it. So in the kill reports (`k`), `gone` always means the process had exited before
 *    the walk got to it, never that this walk ended it; `exited` means the walk ended it, or
 *    that it was already exiting when the walk tried (TerminateProcess refuses such a process,
 *    and the walk waits for it). A browser given with `notAfterUs` is not looked at and is
 *    reported `skipped`.
 * 4. It prints one line `W{n, h, b, k, l, f}`: snapshot kind, handle kind, browser statuses,
 *    the kill reports, the PIDs the last snapshot still showed in the trees and when the first
 *    snapshot had been taken
 *    ({@link parseWindowsTreeKillOutput}).
 *
 * Not reached: a process whose parent in the tree had already exited when it was looked at,
 * other than a browser (Chrome starts all of its processes from the browser process).
 *
 * @param req - The browser(s), the creation-time windows, the wait and the snapshot kind.
 * @param rounds - Kill passes before the last snapshot.
 * @returns The script, for `powershell.exe -EncodedCommand`.
 * @throws TypeError for a PID, bound or wait that is not a safe integer.
 *
 * @internal
 * @example
 * ```ts
 * import { windowsTreeKillScript } from './launcher.js'; // internal module
 *
 * const script = windowsTreeKillScript({ browserPid: 9400, notBeforeUs: 1_765_700_000_000_000, waitMs: 2_000 });
 * ```
 */
export function windowsTreeKillScript(
  req: WindowsTreeWalkRequest,
  rounds = WINDOWS_WALK_ROUNDS,
): string {
  const roots = treeRoots(req);
  const waitMs = Math.round(req.waitMs);
  if (!Number.isSafeInteger(waitMs) || !Number.isSafeInteger(rounds)) {
    throw new TypeError(`not a wait or round count: ${String(req.waitMs)}, ${String(rounds)}`);
  }
  const tol = String(SAME_PROCESS_TOLERANCE_US);
  return [
    "$ErrorActionPreference = 'Stop'",
    ...rootLines(roots),
    `$forceCim = $${req.forceCim === true ? 'true' : 'false'}`,
    // A cast, not a method call (Constrained Language Mode): ticks of 100 ns.
    `$deadline = (Get-Date) + [timespan][long]${String(Math.max(0, waitMs) * 10_000)}`,
    ...WINDOWS_SNAPSHOT_LINES,
    ...WINDOWS_TREE_LINES,
    '$bk = @{}',
    '$bh = @{}',
    'foreach ($P in $order) {',
    "  $bs = 'gone'",
    '  $w = $roots[$P]',
    // A browser with an upper bound has exited (or is left running on purpose): not looked at.
    "  if ($w[1] -gt 0) { $bs = 'skipped' }",
    '  if ($w[1] -le 0) {',
    '    $b = Get-Process -Id $P -ErrorAction SilentlyContinue',
    '    if ($null -ne $b) {',
    '      try {',
    '        $null = $b.Handle',
    '        $bt = Get-Us $b.StartTime',
    `        if ($bt -lt $w[0] - ${tol}) { $bs = 'unverified' }`,
    "        elseif ($b.HasExited) { $w[0] = $bt; $bs = 'gone' }",
    "        else { $w[0] = $bt; Stop-Process -InputObject $b -Force; $bh[$P] = $b; $bs = 'alive' }",
    '      } catch {',
    "        $bs = 'error: ' + $_.Exception.Message",
    '      }',
    '    }',
    '  }',
    '  $bk[[string]$P] = $bs',
    '}',
    ...WINDOWS_HANDLE_LINES,
    '$k = @{}',
    '$left = @()',
    // PID -> creation time of what a pass ended (or found exiting), kept until no snapshot shows
    // it. A later pass can still see it: when its wait ran out first, and even once it has
    // exited, since a snapshot counts threads whose objects are still held. That pass must not
    // open it again and report it gone (or an error once it has left), which hid that this
    // walk ended it (Windows CI, P0-38).
    '$ended = @{}',
    '$f = [long]0',
    'for ($round = 0; ; $round++) {',
    '  $snap = @(Get-Snap)',
    // When the first snapshot had been taken: a process that was not running then is not in it.
    '  if ($round -eq 0) { $f = Get-Us (Get-Date) }',
    '  $live = @{}',
    '  foreach ($x in $snap) { $live[$x.p] = $x.t }',
    // Ended by this walk and no longer running (no row with its PID and creation time): exited.
    "  foreach ($q in @($ended.Keys)) { if ($live[$q] -ne $ended[$q]) { $k[[string]$q] = 'exited'; $ended.Remove($q) } }",
    '  $tree = @(Get-Tree $snap)',
    `  if ($tree.Count -eq 0 -or $round -ge ${String(rounds)}) { $left = @($tree | ForEach-Object { $_.p }); break }`,
    // Handles of this pass only: each is closed once the pass has waited for it.
    '  $held = @{}',
    '  $nheld = @{}',
    '  foreach ($r in $tree) {',
    // Ended by an earlier pass and still listed: waited for below, by snapshot, not ended again.
    '    if ($ended[$r.p] -eq $r.t) { continue }',
    "    $s = 'gone'",
    // Open with only the rights needed (native or framework), and wait on the handle itself:
    // Get-Process reports exiting processes as exited or gone too early (Windows CI).
    "    if ($hk -ne 'get-process') {",
    '      $h = $null',
    '      try {',
    '        $h = Open-Proc $r.p',
    "        if ($null -eq $h) { $s = 'error: OpenProcess failed (access denied, or it exited)' }",
    '        else {',
    '          $c = Get-Born $h',
    "          if ($c -lt 0) { $s = 'error: GetProcessTimes failed' }",
    '          else {',
    '            $v = $c - 116444736000000000',
    '            $dt = [long](($v - ($v % 10)) / 10) - $r.t',
    `            if ($dt -gt ${tol} -or $dt -lt -${tol}) { $s = 'reused' }`,
    "            elseif (Test-Ended $h 0) { $s = 'gone' }",
    "            elseif (End-Proc $h) { $s = 'alive' }",
    // Fails (access denied) for a process that is already exiting, as Chrome's children do
    // once the browser has gone (its job object ends them): wait for it like for the others.
    "            else { $s = 'terminating' }",
    "            if ($s -eq 'alive' -or $s -eq 'terminating') { Close-Proc $nheld[$r.p]; $nheld[$r.p] = $h; $h = $null; $ended[$r.p] = $r.t }",
    '          }',
    '        }',
    "      } catch { $s = 'error: ' + $_.Exception.Message }",
    '      Close-Proc $h',
    '      $k[[string]$r.p] = $s',
    '      continue',
    '    }',
    '    $p = Get-Process -Id $r.p -ErrorAction SilentlyContinue',
    '    if ($null -ne $p) {',
    '      $pinned = $false',
    '      try {',
    '        $null = $p.Handle',
    '        $pinned = $true',
    `        $dt = (Get-Us $p.StartTime) - $r.t`,
    `        if ($dt -gt ${tol} -or $dt -lt -${tol}) { $s = 'reused' }`,
    "        elseif ($p.HasExited) { $s = 'gone' }",
    "        else { Stop-Process -InputObject $p -Force; $held[$r.p] = $p; $s = 'alive'; $ended[$r.p] = $r.t }",
    '      } catch {',
    "        $s = 'error: ' + $_.Exception.Message",
    "        if ($pinned) { try { if ($p.HasExited) { $s = 'gone' } } catch {} }",
    '      }',
    '    }',
    '    $k[[string]$r.p] = $s',
    '  }',
    '  try {',
    '    foreach ($q in @($nheld.Keys)) {',
    '      $was = $k[[string]$q]',
    "      if (Test-Ended $nheld[$q] (Get-Left)) { $k[[string]$q] = 'exited' }",
    "      elseif ($was -eq 'terminating') { $k[[string]$q] = 'error: TerminateProcess failed, and it did not exit' }",
    '    }',
    '    foreach ($q in @($held.Keys)) {',
    '      $p = $held[$q]',
    '      while (-not $p.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 20 }',
    "      if ($p.HasExited) { $k[[string]$q] = 'exited' }",
    '    }',
    '    foreach ($q in @($bh.Keys)) {',
    '      $b = $bh[$q]',
    '      while (-not $b.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 20 }',
    "      if ($b.HasExited) { $bk[[string]$q] = 'exited' }",
    '    }',
    '  } catch {} finally {',
    '    foreach ($q in @($nheld.Keys)) { try { Close-Proc $nheld[$q] } catch {} }',
    '  }',
    // A process this pass could not open (or that looked gone) and still in the tree may be
    // exiting (Chrome's job object ends its sandboxed processes once the browser has gone):
    // snapshot again until it has left, or the wait runs out, before the next pass. So may one
    // that Get-Process saw exit: .NET Framework's HasExited is true once the exit code is set,
    // while the process may still have threads (Windows CI, P0-27n).
    '  $unheld = @{}',
    "  foreach ($r in $tree) { $s = $k[[string]$r.p]; if ($s -eq 'gone' -or $s -like 'error: *' -or ($hk -eq 'get-process' -and $s -eq 'exited') -or $ended[$r.p] -eq $r.t) { $unheld[$r.p] = $r.t } }",
    // Running means: a row with the same PID and creation time, with threads, in a snapshot.
    '  $polled = $null',
    '  while ($unheld.Count -gt 0 -and (Get-Date) -lt $deadline) {',
    '    $polled = @{}',
    '    foreach ($x in @(Get-Snap)) { $t = $unheld[$x.p]; if ($null -ne $t -and $x.t -eq $t) { $polled[$x.p] = $true } }',
    '    if ($polled.Count -eq 0) { break }',
    '    Start-Sleep -Milliseconds 50',
    '  }',
    // One this walk ended and that has since left has exited. One that could not be opened and
    // has since exited is gone, not an error (it exited between the snapshot and OpenProcess).
    "  if ($null -ne $polled) { foreach ($q in @($unheld.Keys)) { if ($null -ne $polled[$q]) { continue }; if ($ended[$q] -eq $unheld[$q]) { $k[[string]$q] = 'exited'; $ended.Remove($q) } elseif ($k[[string]$q] -like 'error: *') { $k[[string]$q] = 'gone' } } }",
    '}',
    // A browser ended before a first snapshot with nothing left to end was not waited for in
    // a pass: wait for it here (Windows CI, P0-27n).
    'try {',
    '  foreach ($q in @($bh.Keys)) {',
    "    if ($bk[[string]$q] -ne 'alive') { continue }",
    '    $b = $bh[$q]',
    '    while (-not $b.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 20 }',
    "    if ($b.HasExited) { $bk[[string]$q] = 'exited' }",
    '  }',
    '} catch {}',
    "$n = $(if ($null -eq $nt) { 'cim' } else { 'native' })",
    // Hashtables, not [pscustomobject] casts, which Constrained Language Mode refuses.
    '$out = @{ n = $n; h = $hk; b = @($order | ForEach-Object { @{ p = [long]$_; s = $bk[[string]$_] } }); k = @($k.Keys | ForEach-Object { @{ p = [long]$_; s = $k[$_] } }); l = @($left); f = $f }',
    "'W' + (ConvertTo-Json -InputObject $out -Compress -Depth 4)",
  ].join('\n');
}

/**
 * Parses what {@link windowsTreeKillScript} printed: its `W` line.
 *
 * @param output - What PowerShell printed.
 * @returns The walk's report, or `undefined` when there is no well-formed `W` line.
 *
 * @internal
 * @example
 * ```ts
 * import { parseWindowsTreeKillOutput } from './launcher.js'; // internal module
 *
 * parseWindowsTreeKillOutput('W{"n":"native","b":[{"p":9400,"s":"exited"}],"k":[{"p":9412,"s":"exited"}],"l":[]}\r\n');
 * // { snapshot: 'native', browser: 'exited', browsers: [{ pid: 9400, status: 'exited' }],
 * //   killed: [{ pid: 9412, status: 'exited' }], remaining: [] }
 * ```
 */
export function parseWindowsTreeKillOutput(
  output: string,
): Omit<WindowsTreeWalkResult, 'failure' | 'elapsedMs'> | undefined {
  for (const line of output.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.startsWith('W')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.slice(1));
    } catch {
      return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const { n, h, b, k, l, f } = parsed as Record<string, unknown>;
    const handles = handleKind(h);
    const list = (v: unknown): unknown[] =>
      Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
    if (!Array.isArray(l) && l !== undefined && l !== null && typeof l !== 'number') {
      return undefined;
    }
    const reports = (v: unknown): WindowsKillReport[] =>
      list(v).flatMap((row) => {
        if (typeof row !== 'object' || row === null) return [];
        const { p, s } = row as Record<string, unknown>;
        return typeof p === 'number' && typeof s === 'string' ? [{ pid: p, status: s }] : [];
      });
    const killed = reports(k);
    const browsers = typeof b === 'string' ? undefined : reports(b);
    const first = typeof b === 'string' ? b : browsers?.[0]?.status;
    return {
      ...(n === 'native' || n === 'cim' ? { snapshot: n } : {}),
      ...(handles === undefined ? {} : { handles }),
      ...(first === undefined ? {} : { browser: first }),
      ...(browsers === undefined || browsers.length === 0 ? {} : { browsers }),
      killed,
      remaining: list(l).filter((pid): pid is number => typeof pid === 'number'),
      ...(typeof f === 'number' && f > 0 ? { firstSnapshotUs: f } : {}),
    };
  }
  return undefined;
}

/** Arguments that run a script with Windows PowerShell, encoded so no quoting applies. */
function powershellArgs(script: string): string[] {
  return [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
  ];
}

/** Turns a walk's output into its result, or says why there is none. */
function treeWalkResult(out: CommandOutput, elapsedMs: number): WindowsTreeWalkResult {
  const parsed = parseWindowsTreeKillOutput(out.stdout);
  if (parsed !== undefined) return { ...parsed, elapsedMs };
  const why =
    out.error ??
    `printed something other than expected (${JSON.stringify(out.stdout.trim().slice(0, 120))})`;
  const tail = out.stderr.trim().replace(/\s+/g, ' ').slice(-300);
  return {
    killed: [],
    remaining: [],
    elapsedMs,
    failure: `the tree walk (Windows PowerShell) ${why}, after ${String(elapsedMs)} ms${tail === '' ? '' : `; stderr: ${tail}`}`,
  };
}

/**
 * Runs {@link windowsTreeKillScript} and blocks until it ends (bounded by `timeoutMs`): used
 * while Node holds the browser's handle, which Node only releases from the event loop, so the
 * browser's PID cannot change hands during the walk (the walk's request then has no
 * `notAfterUs`). Also used by the process-exit hook, where only synchronous work runs.
 *
 * @param req - What to walk.
 * @param timeoutMs - Bound on the whole run.
 * @returns What the walk did, or why it did not report.
 *
 * @internal
 * @example
 * ```ts
 * import { runWindowsTreeKillSync } from './launcher.js'; // internal module
 *
 * const { remaining, failure } = runWindowsTreeKillSync({ browserPid: 9400, notBeforeUs: 0, waitMs: 2_000 }, 5_000);
 * ```
 */
export function runWindowsTreeKillSync(
  req: WindowsTreeWalkRequest,
  timeoutMs: number,
): WindowsTreeWalkResult {
  const started = monotonicNow();
  const result = spawnSync(
    windowsSystemTool(process.env, 'WindowsPowerShell\\v1.0\\powershell.exe'),
    powershellArgs(windowsTreeKillScript(req)),
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: MAX_COMMAND_OUTPUT,
    },
  );
  const elapsedMs = Math.round(monotonicNow() - started);
  const error =
    result.error !== undefined
      ? (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT'
        ? `timed out after ${String(timeoutMs)} ms`
        : result.error.message
      : result.status !== 0
        ? `exited with ${String(result.status ?? result.signal)}`
        : undefined;
  return treeWalkResult(
    {
      stdout: result.stdout ?? '',
      stderr: (result.stderr ?? '').slice(-2000),
      ...(error === undefined ? {} : { error }),
    },
    elapsedMs,
  );
}

/**
 * Runs {@link windowsTreeKillScript} without blocking: used after Node has seen the browser
 * exit, when its PID may belong to another program already (the request then sets
 * `notAfterUs`).
 *
 * @param req - What to walk.
 * @param timeoutMs - Bound on the whole run.
 * @param run - Runs PowerShell; tests pass fakes. Default {@link runCommandAsync}.
 * @returns What the walk did, or why it did not report.
 *
 * @internal
 * @example
 * ```ts
 * import { runWindowsTreeKill } from './launcher.js'; // internal module
 *
 * const r = await runWindowsTreeKill({ browserPid: 9400, notBeforeUs: 0, notAfterUs: 1, waitMs: 2_000 }, 8_000);
 * ```
 */
export async function runWindowsTreeKill(
  req: WindowsTreeWalkRequest,
  timeoutMs: number,
  run: RunCommandAsync = runCommandAsync,
): Promise<WindowsTreeWalkResult> {
  const started = monotonicNow();
  const out = await run(
    windowsSystemTool(process.env, 'WindowsPowerShell\\v1.0\\powershell.exe'),
    powershellArgs(windowsTreeKillScript(req)),
    timeoutMs,
  );
  return treeWalkResult(out, Math.round(monotonicNow() - started));
}

/** Lets pending I/O callbacks (a child's exit event among them) run before a decision. */
const yieldToIo = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/**
 * How much blocked-event-loop time the Windows teardown's wait for the browser does not count
 * against its bound, at most (see {@link stallTolerantClock}).
 */
export const MAX_STALL_CREDIT_MS = 5_000;

/**
 * A clock for bounds that a blocked event loop must not use up. Between two reads it advances
 * by the real time that passed, but by at most `maxStepMs`: a wait that polls every 50 ms and
 * finds a 4 s gap between two polls (the event loop was blocked, seen on Windows CI) counts
 * 250 ms of it. So a bound of 3 s still gives the OS and Node 3 s of polling to see a process
 * exit. So that this never waits forever, the clock never lags the real time by more than
 * `maxStallMs`. Used by the Windows teardown only.
 *
 * @param options - The real clock and the limits.
 * @returns The clock; `resync()` counts the time since the last read in full (for an awaited
 *   command, which is not a stall), and `stalledMs()` says how much time was not counted.
 *
 * @internal
 * @example
 * ```ts
 * import { stallTolerantClock, waitUntilGone } from './launcher.js'; // internal module
 *
 * const clock = stallTolerantClock();
 * await waitUntilGone(() => !exited(), { timeoutMs: 3_000, now: clock.now });
 * ```
 */
export function stallTolerantClock(
  options: {
    readonly now?: () => number;
    readonly maxStepMs?: number;
    readonly maxStallMs?: number;
  } = {},
): { now: () => number; resync: () => void; stalledMs: () => number } {
  const real = options.now ?? monotonicNow;
  const maxStepMs = options.maxStepMs ?? 250;
  const maxStallMs = options.maxStallMs ?? MAX_STALL_CREDIT_MS;
  const start = real();
  let last = start;
  let counted = 0;
  const read = (full: boolean): number => {
    const t = real();
    counted += full ? t - last : Math.min(t - last, maxStepMs);
    last = t;
    return start + Math.max(counted, t - start - maxStallMs);
  };
  return {
    now: () => read(false),
    resync: () => {
      read(true);
    },
    stalledMs: () => Math.round(Math.min(Math.max(0, last - start - counted), maxStallMs)),
  };
}

/** How many PowerShell runs after the first one a teardown makes, at most, to end what is left. */
const MAX_WINDOWS_KILL_ROUNDS = 2;

/**
 * Inputs of {@link killWindowsBrowserTree}. Everything that touches the system is injected, so
 * the Windows teardown runs in unit tests on any host.
 *
 * @internal
 * @example
 * ```ts
 * import type { WindowsTreeKillOptions } from './launcher.js'; // internal module
 *
 * const opts: Partial<WindowsTreeKillOptions> = { timeoutMs: 3_000 };
 * ```
 */
export interface WindowsTreeKillOptions {
  /** The browser's PID. */
  readonly browserPid: number;
  /** The browser's profile folder, which every process of its tree names. */
  readonly userDataDir: string;
  /** Whether Node has seen the browser process exit (its handle, so PID reuse cannot fool it). */
  readonly browserExited: () => boolean;
  /** Ends the browser process through its handle (`child.kill()`). */
  readonly killBrowser: () => void;
  /**
   * `Date.now()` just before the browser was spawned: none of its processes was created
   * earlier (see {@link WindowsTreeWalkRequest.notBeforeUs}).
   */
  readonly launchedAtMs: number;
  /** `Date.now()` when Node saw the browser exit, once it has. */
  readonly exitSeenAtMs?: () => number | undefined;
  /** Wall clock, ms, for when `exitSeenAtMs` has no answer. Default `Date.now`. */
  readonly wallNow?: () => number;
  /**
   * The monotonic clock (`now`) just before the browser was spawned. With it, a system clock
   * step since the launch (wall and monotonic time apart by more than
   * {@link WINDOWS_CLOCK_STEP_MS}) makes the teardown also list by profile folder, since the
   * walk's creation-time window comes from the wall clock.
   */
  readonly launchedAtMonotonicMs?: number;
  /** Have the walk read the table with `Get-CimInstance` only ({@link WINDOWS_SNAPSHOT_ENV}). */
  readonly forceCimSnapshot?: boolean;
  /**
   * Instead of the tree walk, list by profile folder: after a clean exit (to report what the
   * first listing showed as `leftovers`), and also after a successful forced walk, with the
   * longer bounds of {@link WINDOWS_FIRST_LIST_TIMEOUT_MS}. `kill()` turns it on when
   * `PRISM_DEBUG_WINDOWS_CLOSE=1`.
   */
  readonly diagnoseCleanExit?: boolean;
  /**
   * The tree walk while Node has not seen the browser exit, blocking (see
   * {@link runWindowsTreeKillSync}). Default {@link runWindowsTreeKillSync}.
   */
  readonly walkTreeBlocking?: (
    req: WindowsTreeWalkRequest,
    timeoutMs: number,
  ) => WindowsTreeWalkResult;
  /** The tree walk after a clean exit. Default {@link runWindowsTreeKill}. */
  readonly walkTree?: (
    req: WindowsTreeWalkRequest,
    timeoutMs: number,
  ) => Promise<WindowsTreeWalkResult>;
  /**
   * Ends the targets (verified, see {@link windowsKillScript}), waits up to `waitMs` for them,
   * then lists the table, all within `timeoutMs`. Default {@link runWindowsProcessScript}.
   */
  readonly killAndList?: (
    targets: readonly WindowsKillTarget[],
    waitMs: number,
    timeoutMs: number,
  ) => Promise<WindowsScriptResult>;
  /** How long to wait for the browser to go (see {@link stallTolerantClock}). */
  readonly timeoutMs: number;
  /**
   * Cap on the PowerShell runs after a clean exit or a failed walk, from the call. Default
   * {@link WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS}; tests with real (possibly cold) PowerShell
   * pass more. Not used when diagnosing.
   */
  readonly listBudgetMs?: number;
  /** Real clock, ms. */
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Lets pending I/O run before the browser is reported alive. Default `setImmediate`. */
  readonly yieldToIo?: () => Promise<void>;
}

/**
 * What {@link killWindowsBrowserTree} saw.
 *
 * @internal
 * @example
 * ```ts
 * import type { WindowsTreeKillResult } from './launcher.js'; // internal module
 *
 * const r: WindowsTreeKillResult = { mode: 'clean-exit', remaining: [], stalledMs: 0 };
 * ```
 */
export interface WindowsTreeKillResult {
  /**
   * `clean-exit`: the browser had exited on its own, so it was not killed; what was left of
   * its tree was found by a tree walk (or, when that failed or when diagnosing, by a listing
   * by profile folder) and ended, unless `listFailure` says why the table could not be read.
   * `walked`: the browser was killed and a tree walk, run while Node held its handle, ended
   * its tree and checked it with a last snapshot. `listed`: the browser was killed and the
   * process table listed (the walk failed, or diagnosing). `list-failed`: the browser was
   * killed (through its handle, and by the walk if that got so far) and a listing was due but
   * the table could not be read, so nothing else was checked.
   */
  readonly mode: 'clean-exit' | 'walked' | 'listed' | 'list-failed';
  /** PIDs alive at the end (the browser's while Node has not seen it exit); empty once gone. */
  readonly remaining: readonly number[];
  /**
   * Why the process table could not be read. With mode `listed`, a later run failed, so what
   * was left after the last kills was not checked by a listing.
   */
  readonly listFailure?: string;
  /** Why the tree walk did not report (then a listing by profile folder was due). */
  readonly walkFailure?: string;
  /** How the tree walk read the process table, when it reported. */
  readonly walkSnapshot?: 'native' | 'cim';
  /** How the tree walk opened the processes it ended, when it said. */
  readonly walkHandles?: WindowsHandleKind;
  /**
   * When the walk reported something left: the browser's walk status and each remaining
   * process's last walk status (`pid: status`), for diagnosis.
   */
  readonly walkStatuses?: readonly string[];
  /**
   * Set when the wall clock moved against the monotonic one by more than
   * {@link WINDOWS_CLOCK_STEP_MS} since the launch (ms, wall minus monotonic): the walk's window
   * may be off, so the profile listing ran too.
   */
  readonly clockStepMs?: number;
  /** `diagnoseCleanExit` only: what still named the profile after the browser exited on its own. */
  readonly leftovers?: readonly WindowsProcess[];
  /** Processes that could not be ended: `pid: why` (access denied, no creation time). */
  readonly terminateFailures?: readonly string[];
  /** Blocked-event-loop time that did not count against the bound. */
  readonly stalledMs: number;
}

/** Kill statuses after which the process is known not to be ours or not to run. */
const SETTLED_KILL_STATUSES: ReadonlySet<string> = new Set(['exited', 'gone', 'reused']);

/**
 * Ends a launched browser and every process of its tree on Windows, after the grace in which
 * Chrome may exit by itself, and resolves once that is done or the bound is reached.
 *
 * - The browser exited on its own (the usual `Browser.close`, or its CDP pipe was closed):
 *   nothing is killed through its PID, which Windows may have given to another program by
 *   now. The browser process exits before its network service, GPU process and renderers (a
 *   Windows CI run found five of them alive after a clean exit, P0-27m), so its exit proves
 *   nothing about them: a tree walk ({@link runWindowsTreeKill}) ends what is left of the tree
 *   and checks it with a last snapshot. It takes as the browser's children only processes
 *   created under its PID between its launch and Node's sight of its exit (each widened by
 *   {@link WINDOWS_CLOCK_SLACK_MS}). `diagnoseCleanExit` lists by profile folder instead and
 *   reports what the first listing showed (`leftovers`).
 * - Otherwise, while Node has not seen the browser exit (so its PID is still its own): a tree
 *   walk that blocks the event loop ({@link runWindowsTreeKillSync}), so Node keeps the
 *   browser's handle, and its PID, for the whole walk. It ends the browser, then every process
 *   of its tree that a creation-time-checked walk finds, and checks with a last snapshot
 *   (`walked` mode). Then the browser is ended through Node's handle too.
 * - When the walk does not report (PowerShell blocked, timed out), when its snapshot was CIM
 *   (local creation times, see {@link WINDOWS_SNAPSHOT_ENV}), after a clock step, or when
 *   diagnosing, read the process table (PowerShell, `Get-CimInstance`) and, if anything besides the browser
 *   still names the profile ({@link windowsBrowserTreeRows}), end it in a second PowerShell
 *   run that checks each process's creation time against the listing through a handle it
 *   then kills through ({@link windowsKillScript}), waits for it, and lists again; at most
 *   {@link MAX_WINDOWS_KILL_ROUNDS} such runs, all within
 *   {@link WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS} of the start. What the last listing still
 *   shows is reported as remaining. If the table cannot be read in time, nothing was checked
 *   (`list-failed`, or `clean-exit` with `listFailure`).
 * - Last, wait until Node has seen the browser exit, on a {@link stallTolerantClock} so a
 *   blocked event loop does not use up `timeoutMs`, letting pending I/O run before reporting it
 *   alive (its exit event may be queued).
 *
 * PID reuse: every kill goes through a handle whose creation time matched a snapshot, and the
 * walk never takes a process created under the browser's PID outside the window in which
 * that PID was the browser's (P0-27j; before, `taskkill /T` picked descendants by parent PID
 * alone and could end what an earlier owner of the PID had left running). Not tested with a
 * real reused PID: one cannot be made to be reused on purpose. The selection itself
 * (`Get-Tree`) runs on fixture rows in a Windows CI test ({@link windowsTreeSelectionScript}),
 * and on real processes with windows that end before or start after them. The window comes
 * from Node's wall clock and the kernel's creation times, so a system clock step during the
 * session could make the walk miss a child or, by up to the step, widen the window; when
 * `launchedAtMonotonicMs` shows the wall clock moved more than {@link WINDOWS_CLOCK_STEP_MS}
 * against the monotonic one, the profile listing runs too (`clockStepMs`).
 *
 * A walk that did not end a still-running browser itself (`unverified`, `error: …`) counts as
 * not reported: the profile listing runs, since the browser may have started a child after
 * the walk's last snapshot.
 *
 * Bounds, after the call: the blocking walk takes at most {@link WINDOWS_TREE_WALK_TIMEOUT_MS}
 * (a PowerShell start and a few snapshots, usually well under 1 s); then the wait for the
 * browser, at most `timeoutMs` (3 s in `kill()`). The clean-exit walk and the PowerShell
 * listings, when due, end by {@link WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS} after the call, and
 * the browser wait does not restart after them. So the teardown resolves within
 * max(8 s, 5 s + `timeoutMs`) (8 s in `kill()`), plus up to {@link MAX_STALL_CREDIT_MS} only
 * while the event loop is blocked, and never hangs. When diagnosing, runs may take until
 * `timeoutMs` + {@link WINDOWS_FIRST_LIST_TIMEOUT_MS}.
 *
 * @param options - Browser, bound and injectable system calls.
 * @returns How the tree was handled and what was still alive at the end.
 *
 * @internal
 * @example
 * ```ts
 * import { killWindowsBrowserTree } from './launcher.js'; // internal module
 *
 * const { remaining } = await killWindowsBrowserTree({
 *   browserPid: child.pid,
 *   userDataDir: browser.userDataDir,
 *   browserExited: () => child.exitCode !== null || child.signalCode !== null,
 *   killBrowser: () => child.kill(),
 *   launchedAtMs,
 *   timeoutMs: 3_000,
 * });
 * ```
 */
export async function killWindowsBrowserTree(
  options: WindowsTreeKillOptions,
): Promise<WindowsTreeKillResult> {
  const { browserPid, userDataDir, browserExited } = options;
  const realNow = options.now ?? monotonicNow;
  const killAndList =
    options.killAndList ??
    ((targets, waitMs, timeoutMs) =>
      runWindowsProcessScript({ targets, waitMs, list: true, timeoutMs }));
  const walkTreeBlocking = options.walkTreeBlocking ?? runWindowsTreeKillSync;
  const walkTree = options.walkTree ?? ((req, timeoutMs) => runWindowsTreeKill(req, timeoutMs));
  const yieldIo = options.yieldToIo ?? yieldToIo;
  const diagnose = options.diagnoseCleanExit === true;
  // An exit of the browser process says nothing about its children: Chrome's browser process
  // exits before its network service, GPU process and renderers do (P0-27m), so a clean exit
  // is checked too.
  const cleanExit = browserExited();
  const started = realNow();
  const hardDeadline = diagnose
    ? realNow() + options.timeoutMs + WINDOWS_FIRST_LIST_TIMEOUT_MS
    : started + (options.listBudgetMs ?? WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS);
  const notBeforeUs = Math.round((options.launchedAtMs - WINDOWS_CLOCK_SLACK_MS) * 1_000);
  const cim = options.forceCimSnapshot === true ? { forceCim: true } : {};
  let walk: WindowsTreeWalkResult | undefined;
  if (!cleanExit) {
    // Blocking, so Node keeps the browser's handle, and its PID, until the walk is done.
    walk = walkTreeBlocking(
      { browserPid, notBeforeUs, waitMs: WINDOWS_WALK_EXIT_WAIT_MS, ...cim },
      WINDOWS_TREE_WALK_TIMEOUT_MS,
    );
    // A browser the walk did not end itself (not verified as ours, or refused) may have
    // started a child after the walk's last snapshot: that walk does not count as a check.
    const b = walk.browser;
    if (walk.failure === undefined && (b === 'unverified' || b?.startsWith('error: ') === true)) {
      walk = { ...walk, failure: `the tree walk did not end the browser (${b})` };
    }
    // Through the handle: harmless if the walk already ended it, needed if it failed.
    options.killBrowser();
  } else if (!diagnose) {
    const seenMs = options.exitSeenAtMs?.() ?? (options.wallNow ?? Date.now)();
    walk = await walkTree(
      {
        browserPid,
        notBeforeUs,
        notAfterUs: Math.round((seenMs + WINDOWS_CLOCK_SLACK_MS) * 1_000),
        waitMs: WINDOWS_WALK_EXIT_WAIT_MS,
        ...cim,
      },
      Math.max(1, Math.min(WINDOWS_FIRST_LIST_TIMEOUT_MS, Math.round(hardDeadline - realNow()))),
    );
  }
  const walkFailure = walk?.failure;
  const walked = walk !== undefined && walkFailure === undefined;
  // The walk's window comes from the wall clock: after a clock step, cross-check by profile.
  const clockStepMs =
    options.launchedAtMonotonicMs === undefined
      ? 0
      : Math.round(
          (options.wallNow ?? Date.now)() -
            options.launchedAtMs -
            (realNow() - options.launchedAtMonotonicMs),
        );
  const clockStepped = Math.abs(clockStepMs) > WINDOWS_CLOCK_STEP_MS;

  const clock = stallTolerantClock({ now: realNow });
  const deadline = clock.now() + options.timeoutMs;
  // A walk that reported has checked the tree with its last snapshot: listing too would hold
  // close() on another PowerShell run. Only diagnosing lists then, or after a clock step, or
  // after a CIM snapshot: CIM gives creation times in local time, which can be an hour off
  // around a daylight-saving change, so that walk may have missed a child.
  const listing = diagnose || !walked || clockStepped || walk?.snapshot === 'cim';
  const terminateFailures = new Map<number, string>();
  let listFailure: string | undefined;
  let listedOnce = false;
  let leftovers: WindowsProcess[] | undefined;
  let remainingTree: number[] = walk === undefined || !walked ? [] : [...walk.remaining];
  if (walk !== undefined && walked) {
    const status = new Map(walk.killed.map((k) => [k.pid, k.status]));
    for (const pid of remainingTree) {
      const st = status.get(pid);
      if (st?.startsWith('error: ') === true)
        terminateFailures.set(pid, st.slice('error: '.length));
    }
  }
  let targets: WindowsProcess[] = [];
  for (let round = 0; listing; round++) {
    const left = Math.round(hardDeadline - realNow());
    // No time for another run: what the last listing showed is what is left.
    if (left <= 0) {
      if (round === 0) {
        listFailure = `no time was left to list processes after ${walk === undefined ? 'the exit' : 'the tree walk'}`;
      }
      break;
    }
    const waitMs =
      targets.length === 0
        ? 0
        : Math.max(
            WINDOWS_KILL_MIN_EXIT_WAIT_MS,
            Math.min(WINDOWS_KILL_EXIT_WAIT_MS, Math.round(deadline - clock.now())),
          );
    const cap = round === 0 ? WINDOWS_FIRST_LIST_TIMEOUT_MS : WINDOWS_LIST_TIMEOUT_MS + waitMs;
    clock.now();
    const run = await killAndList(targets, waitMs, Math.max(1, Math.min(cap, left)));
    // Waiting for PowerShell is not a stall.
    clock.resync();
    const status = new Map((run.killed ?? []).map((k) => [k.pid, k.status]));
    for (const { pid } of targets) {
      const s = status.get(pid);
      if (s?.startsWith('error: ') === true) terminateFailures.set(pid, s.slice('error: '.length));
      else if (s === 'unverified') terminateFailures.set(pid, 'no creation time, so not ended');
    }
    if (run.processes === undefined) {
      listFailure = run.failure ?? 'Windows PowerShell printed no process list';
      // Ended and seen exit (or not ours) is settled; anything else may still run.
      remainingTree = targets
        .filter((row) => !SETTLED_KILL_STATUSES.has(status.get(row.pid) ?? ''))
        .map((row) => row.pid);
      break;
    }
    listedOnce = true;
    const rows = windowsBrowserTreeRows(run.processes, userDataDir).filter(
      (row) => row.pid !== browserPid,
    );
    if (round === 0 && cleanExit && diagnose) leftovers = rows;
    remainingTree = rows.map((row) => row.pid);
    for (const row of rows) {
      if (row.createdUs <= 0) terminateFailures.set(row.pid, 'no creation time, so not ended');
    }
    // A row without a creation time cannot be checked against reuse, so it is not ended.
    const killable = rows.filter((row) => row.createdUs > 0);
    if (killable.length === 0 || round >= MAX_WINDOWS_KILL_ROUNDS) break;
    targets = killable;
  }
  // Only what is left can have been refused for good.
  for (const pid of [...terminateFailures.keys()]) {
    if (!remainingTree.includes(pid)) terminateFailures.delete(pid);
  }

  if (!browserExited()) {
    await waitUntilGone(() => !browserExited(), {
      timeoutMs: Math.max(0, deadline - clock.now()),
      now: clock.now,
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    });
    if (!browserExited()) await yieldIo();
  }
  const mode = cleanExit
    ? 'clean-exit'
    : !listing
      ? 'walked'
      : listedOnce
        ? 'listed'
        : 'list-failed';
  return {
    mode,
    remaining: [...(browserExited() ? [] : [browserPid]), ...remainingTree],
    ...(listFailure === undefined ? {} : { listFailure }),
    ...(walkFailure === undefined ? {} : { walkFailure }),
    ...(walk?.snapshot === undefined ? {} : { walkSnapshot: walk.snapshot }),
    ...(walk?.handles === undefined ? {} : { walkHandles: walk.handles }),
    ...(walk !== undefined && walk.remaining.length > 0
      ? {
          walkStatuses: [
            `browser: ${walk.browser ?? '?'}`,
            ...walk.remaining.map(
              (pid) =>
                `${String(pid)}: ${walk?.killed.find((k) => k.pid === pid)?.status ?? 'not tried'}`,
            ),
          ],
        }
      : {}),
    ...(clockStepped ? { clockStepMs } : {}),
    ...(leftovers === undefined ? {} : { leftovers }),
    ...(terminateFailures.size === 0
      ? {}
      : {
          terminateFailures: [...terminateFailures].map(([pid, why]) => `${String(pid)}: ${why}`),
        }),
    stalledMs: clock.stalledMs(),
  };
}

/**
 * Turns what {@link killWindowsBrowserTree} saw into the result of `kill()`.
 *
 * @param pid - The browser's PID.
 * @param result - What the teardown saw.
 * @param elapsedMs - How long the teardown took.
 * @returns `cleared: true` when nothing was left and the tree walk's last snapshot, or the last
 *   listing, said so.
 *
 * @internal
 * @example
 * ```ts
 * import { windowsKillOutcome } from './launcher.js'; // internal module
 *
 * windowsKillOutcome(9400, { mode: 'clean-exit', remaining: [], stalledMs: 0 }, 1); // { cleared: true }
 * ```
 */
export function windowsKillOutcome(
  pid: number,
  result: WindowsTreeKillResult,
  elapsedMs: number,
): KillOutcome {
  // Only a walk's last snapshot or a listing counts: the browser process exits before its
  // children (P0-27m). A listing is due whenever the walk did not report, and a failed one
  // sets listFailure.
  const checked = result.listFailure === undefined;
  if (checked && result.remaining.length === 0) return { cleared: true };
  const ms = `${String(Math.round(elapsedMs))} ms after ${result.mode === 'clean-exit' ? 'it exited on its own' : 'the kill'}`;
  const stalled =
    result.stalledMs > 0
      ? ` (the event loop was blocked for ${String(result.stalledMs)} ms of that, which did not count against the wait bound)`
      : '';
  const refused =
    result.terminateFailures === undefined
      ? ''
      : `; could not end ${result.terminateFailures.join(', ')}`;
  const walkNote =
    result.walkFailure === undefined
      ? 'the tree walk, run while the browser was alive, ended its children'
      : `the tree walk failed too (${result.walkFailure})`;
  const failedWalk =
    result.walkFailure === undefined ? '' : `; the tree walk failed (${result.walkFailure})`;
  let what: string;
  if (result.mode === 'clean-exit' && result.remaining.length === 0) {
    what = `the browser process exited on its own, but its other processes could not be listed (${result.listFailure ?? 'unknown error'}), so they were not checked`;
  } else if (result.mode === 'list-failed') {
    what = `its processes could not be listed (${result.listFailure ?? 'unknown error'}), so they were not checked (${walkNote}); ${
      result.remaining.length === 0
        ? 'the browser process itself exited'
        : `the browser process itself was still alive ${ms}${stalled}`
    }`;
  } else if (result.remaining.length > 0) {
    what = `browser processes were still alive ${ms}${stalled} (PIDs ${result.remaining.join(', ')})${refused}`;
    if (result.listFailure !== undefined)
      what += `; the last listing failed: ${result.listFailure}`;
    what += failedWalk;
  } else {
    what = `what was ended exited, but no listing confirmed that nothing else was left (${result.listFailure ?? 'unknown error'})${failedWalk}`;
  }
  return { cleared: false, warning: `Browser ${String(pid)} did not shut down cleanly: ${what}.` };
}

/**
 * One line naming the Windows teardown path that ran and what it saw, for
 * {@link BrowserProcess.teardownReport}.
 *
 * @param result - What {@link killWindowsBrowserTree} saw.
 * @param elapsedMs - How long it took.
 * @returns The line.
 *
 * @internal
 * @example
 * ```ts
 * import { windowsTeardownReport } from './launcher.js'; // internal module
 *
 * windowsTeardownReport({ mode: 'clean-exit', remaining: [], stalledMs: 0 }, 640.2);
 * // 'mode clean-exit, remaining none, in 640 ms'
 * ```
 */
export function windowsTeardownReport(result: WindowsTreeKillResult, elapsedMs: number): string {
  const { mode, remaining, stalledMs, leftovers: _leftovers, ...rest } = result;
  const extra = Object.entries(rest)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `, ${k} ${Array.isArray(v) ? v.join('; ') : String(v)}`)
    .join('');
  return `mode ${mode}, remaining ${remaining.length === 0 ? 'none' : remaining.join(', ')}${extra}, in ${String(Math.round(elapsedMs))} ms${stalledMs > 0 ? ` (${String(stalledMs)} ms stalled)` : ''}`;
}

/**
 * Describes what `PRISM_DEBUG_WINDOWS_CLOSE=1` found after a clean exit, for a Node warning
 * with code `PRISM_WINDOWS_CLOSE_DEBUG`; `undefined` when it did not look.
 *
 * @param pid - The browser's PID.
 * @param result - What {@link killWindowsBrowserTree} saw with `diagnoseCleanExit`.
 * @param elapsedMs - How long the listing and the kills took.
 * @returns One line.
 *
 * @internal
 * @example
 * ```ts
 * import { windowsCleanExitReport } from './launcher.js'; // internal module
 *
 * windowsCleanExitReport(9400, { mode: 'clean-exit', remaining: [], leftovers: [], stalledMs: 0 }, 900);
 * // 'Browser 9400 exited on its own; no process named its profile afterwards (checked in 900 ms).'
 * ```
 */
export function windowsCleanExitReport(
  pid: number,
  result: WindowsTreeKillResult,
  elapsedMs: number,
): string | undefined {
  const prefix = `Browser ${String(pid)} exited on its own; `;
  const ms = `${String(Math.round(elapsedMs))} ms`;
  if (result.mode !== 'clean-exit') return undefined;
  if (result.leftovers === undefined) {
    return result.listFailure === undefined
      ? undefined
      : `${prefix}could not check for leftover processes: ${result.listFailure}.`;
  }
  if (result.leftovers.length === 0) {
    return `${prefix}no process named its profile afterwards (checked in ${ms}).`;
  }
  const rows = result.leftovers
    .map((row) => `${String(row.pid)} ${(row.commandLine ?? '?').slice(0, 160)}`)
    .join(' | ');
  return `${prefix}${String(result.leftovers.length)} processes still named its profile afterwards and were ended (${ms}; still alive: ${result.remaining.length === 0 ? 'none' : result.remaining.join(', ')}): ${rows}`;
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
  /** How long `kill()` waits for the process tree to clear. Default {@link DEFAULT_KILL_WAIT_MS}. */
  readonly killWaitMs?: number;
}

/** Browsers not seen to exit yet, with `Date.now()` from just before each was spawned. */
const live = new Map<ChildProcess, number>();
/**
 * Windows: browsers Node has seen exit whose teardown has not cleared their tree yet (`kill()`
 * not called, still running, or it reported something left), with their launch and exit
 * times. The exit hook walks what is left of their trees (P0-27m: the browser process exits
 * before its children).
 */
const exitedUnchecked = new Map<
  ChildProcess,
  { readonly launchedAtMs: number; readonly exitSeenAtMs: number }
>();
/** Temporary profiles not removed yet; the exit hook removes what `kill()` did not. */
const liveProfiles = new Set<string>();
let exitHookInstalled = false;

/**
 * A browser the Windows process-exit hook must end: its PID, whether Node has seen it exit
 * (and when), when it was launched and how to end it through its handle.
 *
 * @internal
 * @example
 * ```ts
 * import type { ExitHookBrowser } from './launcher.js'; // internal module
 *
 * const b: ExitHookBrowser = { pid: 9400, running: true, launchedAtMs: Date.now(), kill: () => undefined };
 * ```
 */
export interface ExitHookBrowser {
  readonly pid: number | undefined;
  readonly running: boolean;
  readonly launchedAtMs: number;
  /**
   * `Date.now()` when Node saw the browser exit, for a browser that exited on its own and
   * whose teardown (`kill()`) has not finished: its children may still run (P0-27m).
   */
  readonly exitSeenAtMs?: number;
  readonly kill: () => void;
}

/**
 * The Windows half of the process-exit hook: ends every browser Node has not seen exit, and
 * their trees, and what is left of the trees of browsers that exited on their own but whose
 * teardown did not finish (`exitSeenAtMs`; Chrome's browser process exits before its children,
 * P0-27m), in one blocking tree walk (one PowerShell run, no wait for exits, bounded by
 * {@link WINDOWS_TREE_WALK_TIMEOUT_MS} in all, however many browsers there are), then ends each
 * running browser through its handle too.
 *
 * An exited browser is walked like a clean exit in `kill()`: only processes created under its
 * PID between its launch and Node's sight of its exit (each widened by
 * {@link WINDOWS_CLOCK_SLACK_MS}) are taken, and nothing is ended through its PID. If its PID
 * now belongs to another browser of this list (Windows reused it), the exited one is skipped:
 * one walk holds one window per PID. An exited browser without `exitSeenAtMs` is skipped.
 *
 * @param browsers - The browsers whose teardown has not finished.
 * @param walk - The blocking walk. Default {@link runWindowsTreeKillSync}.
 * @param forceCim - Read the table with CIM ({@link WINDOWS_SNAPSHOT_ENV}). Default: from the
 *   environment.
 * @returns Why the trees may survive (the walk failed), or `undefined`.
 *
 * @internal
 * @example
 * ```ts
 * import { endWindowsBrowsersAtExit } from './launcher.js'; // internal module
 *
 * endWindowsBrowsersAtExit([{ pid: 9400, running: true, launchedAtMs, kill: () => child.kill() }]);
 * ```
 */
export function endWindowsBrowsersAtExit(
  browsers: readonly ExitHookBrowser[],
  walk: (
    req: WindowsTreeWalkRequest,
    timeoutMs: number,
  ) => WindowsTreeWalkResult = runWindowsTreeKillSync,
  forceCim = snapshotOptOutFromEnv(false),
): string | undefined {
  const running = browsers.filter(
    (b): b is ExitHookBrowser & { pid: number } => b.running && b.pid !== undefined,
  );
  const runningPids = new Set(running.map((b) => b.pid));
  const exited = browsers.filter(
    (b): b is ExitHookBrowser & { pid: number; exitSeenAtMs: number } =>
      !b.running && b.pid !== undefined && b.exitSeenAtMs !== undefined && !runningPids.has(b.pid),
  );
  const seen = new Set<number>();
  const roots: WindowsTreeRoot[] = [];
  for (const b of [...running, ...exited]) {
    if (seen.has(b.pid)) continue;
    seen.add(b.pid);
    roots.push({
      pid: b.pid,
      notBeforeUs: Math.round((b.launchedAtMs - WINDOWS_CLOCK_SLACK_MS) * 1_000),
      ...(b.running || b.exitSeenAtMs === undefined
        ? {}
        : { notAfterUs: Math.round((b.exitSeenAtMs + WINDOWS_CLOCK_SLACK_MS) * 1_000) }),
    });
  }
  const [first, ...rest] = roots;
  if (first === undefined) return undefined;
  const result = walk(
    {
      browserPid: first.pid,
      notBeforeUs: first.notBeforeUs,
      ...(first.notAfterUs === undefined ? {} : { notAfterUs: first.notAfterUs }),
      waitMs: 0,
      ...(rest.length === 0 ? {} : { others: rest }),
      ...(forceCim ? { forceCim: true } : {}),
    },
    WINDOWS_TREE_WALK_TIMEOUT_MS,
  );
  for (const b of running) b.kill();
  return result.failure === undefined
    ? undefined
    : `${result.failure}, so only the browser processes themselves were killed`;
}

/**
 * Kills the browser and everything it started, without waiting (POSIX): the path of `kill()`
 * and of the process-exit hook, where only synchronous work runs. The browser leads its own
 * process group, which gets SIGKILL. (Windows: {@link killWindowsBrowserTree} and
 * {@link endWindowsBrowsersAtExit}.)
 */
function killTree(child: ChildProcess): undefined {
  if (child.pid === undefined) return undefined;
  const running = child.exitCode === null && child.signalCode === null;
  try {
    // The browser leads its own process group (spawned detached), so this also reaches
    // renderers, the GPU process and the zygote, even if the browser itself already exited.
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // ESRCH: the whole group is gone already.
    if (running) child.kill('SIGKILL');
  }
  return undefined;
}

/** PIDs still alive in the browser's group, for the warning (POSIX only; else empty). */
async function leftoverDescription(pid: number | undefined): Promise<string> {
  if (pid === undefined || process.platform === 'win32') return '';
  const live = await liveGroupMembersAsync(pid);
  return live === undefined || live.length === 0 ? '' : `PIDs ${live.join(', ')}`;
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Last resort if the test process exits without closing its sessions. Only synchronous
  // work runs in an 'exit' handler.
  process.once('exit', () => {
    if (process.platform === 'win32') {
      endWindowsBrowsersAtExit([
        ...[...live].map(([child, launchedAtMs]) => ({
          pid: child.pid,
          running: child.exitCode === null && child.signalCode === null,
          launchedAtMs,
          kill: () => child.kill(),
        })),
        ...[...exitedUnchecked].map(([child, times]) => ({
          pid: child.pid,
          running: false,
          ...times,
          kill: () => undefined,
        })),
      ]);
    } else {
      for (const child of live.keys()) killTree(child);
    }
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
  // Bounds the creation times of the browser's processes from below (Windows tree walk).
  const launchedAtMs = Date.now();
  const launchedAtMonotonicMs = monotonicNow();
  const child = spawn(options.executablePath, args, {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    env: { ...process.env, ...options.env },
    windowsHide: true,
  });
  live.set(child, launchedAtMs);
  let exitSeenAtMs: number | undefined;
  let exitStatus: BrowserExit | undefined;
  let treeCleared = false;
  // Before Node releases the browser's handle (and so its PID) in the next turn of its loop.
  child.once('exit', (code, signal) => {
    exitSeenAtMs = Date.now();
    exitStatus = { code, signal, afterMs: monotonicNow() - launchedAtMonotonicMs };
    if (process.platform === 'win32' && !treeCleared) {
      exitedUnchecked.set(child, { launchedAtMs, exitSeenAtMs });
    }
  });
  liveProfiles.add(userDataDir);
  installExitHook();

  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-4000);
  });
  const stderrDone = new Promise<void>((resolve) => {
    if (child.stderr === null) resolve();
    else child.stderr.once('close', () => resolve());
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
    // A process outside the group (Chrome's crashpad handler, see KillOutcome.cleared) can
    // still write into the profile and recreate a folder after rm; keep such a profile for the
    // exit hook to try again.
    if (!existsSync(userDataDir)) liveProfiles.delete(userDataDir);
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
  const killWaitMs = options.killWaitMs ?? DEFAULT_KILL_WAIT_MS;
  const pid = child.pid;
  const hasExited = (): boolean => child.exitCode !== null || child.signalCode !== null;
  // What "the tree is still alive" means on POSIX: any live member of the browser's process
  // group (it leads one, spawned detached). Windows has its own teardown
  // (killWindowsBrowserTree). Each probe sends the group a fresh SIGKILL, which also kills a
  // child forked while the first kill was being delivered (see posixGroupAlive). Members are
  // listed only once Node has reaped the browser: until then the tree counts as alive anyway,
  // so a listing (a `ps` run off Linux) would be wasted.
  const treeAlive = async (): Promise<boolean> => {
    if (pid === undefined) return false;
    if (!hasExited()) {
      signalGroup(pid, { signal: 'SIGKILL' });
      return true;
    }
    return posixGroupAliveAsync(pid, { signal: 'SIGKILL' });
  };
  let killing: Promise<KillOutcome> | undefined;
  let teardown: string | undefined;
  return {
    pid: child.pid,
    executablePath: options.executablePath,
    userDataDir,
    transport,
    exited,
    stderrTail: () => stderr.trim().split('\n').slice(-15).join('\n'),
    stderrDone,
    exitStatus: () => exitStatus,
    teardownReport: () => teardown,
    kill(graceMs = 2_000) {
      killing ??= (async () => {
        let timer: NodeJS.Timeout | undefined;
        const grace = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, graceMs);
        });
        await Promise.race([exited, grace]);
        clearTimeout(timer);
        if (process.platform === 'win32' && pid !== undefined) {
          // The grace timer and the exit event can be due at once (or the event loop was
          // blocked past both): let a queued exit event run before deciding the browser
          // hangs, since on Windows that decision blocks the event loop for a tree walk.
          if (!hasExited()) await yieldToIo();
          transport.close();
          const started = monotonicNow();
          const diagnose = process.env[DEBUG_WINDOWS_CLOSE_ENV] === '1';
          const result = await killWindowsBrowserTree({
            browserPid: pid,
            userDataDir,
            browserExited: hasExited,
            killBrowser: () => child.kill(),
            launchedAtMs,
            exitSeenAtMs: () => exitSeenAtMs,
            launchedAtMonotonicMs,
            forceCimSnapshot: snapshotOptOutFromEnv(true),
            timeoutMs: killWaitMs,
            diagnoseCleanExit: diagnose,
          });
          const elapsedMs = monotonicNow() - started;
          teardown = windowsTeardownReport(result, elapsedMs);
          const outcome = windowsKillOutcome(pid, result, elapsedMs);
          // What was not cleared is left for the exit hook to try again.
          if (outcome.cleared) {
            treeCleared = true;
            exitedUnchecked.delete(child);
          }
          await removeProfile();
          const report = diagnose ? windowsCleanExitReport(pid, result, elapsedMs) : undefined;
          if (report !== undefined) {
            process.emitWarning(report, { code: WINDOWS_CLOSE_DEBUG_WARNING_CODE });
          }
          return outcome;
        }
        transport.close();
        const partial: string | undefined = killTree(child);
        // SIGKILL only starts the teardown: renderers, the GPU process and the zygote may
        // still be running when the call returns, so wait for the group to empty.
        // `!hasExited()` also keeps the wait going until Node has reaped the browser, so
        // `exited` has resolved by the time this returns.
        const started = monotonicNow();
        const cleared = await waitUntilGone(treeAlive, { timeoutMs: killWaitMs });
        const leftover = cleared ? '' : await leftoverDescription(pid);
        await removeProfile();
        if (cleared && partial === undefined) return { cleared: true };
        const reasons = [
          ...(partial === undefined ? [] : [partial]),
          ...(cleared
            ? []
            : [
                `browser processes were still alive ${Math.round(monotonicNow() - started)} ms after the kill${leftover === '' ? '' : ` (${leftover})`}`,
              ]),
        ];
        return {
          cleared: false,
          warning: `Browser ${String(pid)} did not shut down cleanly: ${reasons.join('; ')}.`,
        };
      })();
      return killing;
    },
  };
}
