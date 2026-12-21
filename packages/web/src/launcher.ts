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
   * Waits up to `graceMs` for the process to exit on its own (after `Browser.close`, or once
   * its CDP pipe is closed), then kills it and its process tree (POSIX: its process group;
   * Windows: `taskkill /T /F`, and when that fails, or when the browser had exited on its own,
   * every process still naming its profile, see {@link killWindowsBrowserTree}), waits
   * (bounded) until Node has seen the browser exit and none of them is alive, and removes the
   * temporary profile. What is checked differs on Windows; see {@link KillOutcome.cleared}.
   * Never hangs: when the bound expires it resolves anyway, with `cleared: false` and a
   * warning. On Windows the teardown takes at most about 8 s after the grace (a PowerShell
   * listing after a clean exit: under 1 s warm; a forced kill with a working `taskkill`: about
   * 0.2 s), plus up to 5 s while the event loop is blocked.
   * Idempotent: later calls return the first outcome.
   */
  kill(graceMs?: number): Promise<KillOutcome>;
  /**
   * After `kill()` on Windows: one line saying which teardown path ran (`clean-exit`,
   * `taskkill`, `listed`, `list-failed`), what was left and how long it took, for logs and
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
   * - It exited on its own within the grace (the usual close): no process whose command line
   *   names the browser's profile folder, nor a child of one, is left in a process listing
   *   taken after the exit (anything listed is ended first). The browser process exits before
   *   its children (network service, GPU, renderers), so its exit alone proves nothing; a
   *   Windows CI run saw five of them alive after it (P0-27m). This costs a PowerShell run
   *   per close.
   * - It had to be killed and `taskkill /PID <browser> /T /F`, run while it still ran,
   *   succeeded: only the browser process is checked; its children were ended by `taskkill`
   *   through their parent PID and are not listed (a cold PowerShell start would hold
   *   `close()` for seconds).
   * - It had to be killed and `taskkill` failed: also no process whose command line names the
   *   browser's profile folder, nor a child of one, is left in a process listing taken after
   *   the kills (see {@link killWindowsBrowserTree}).
   *
   * `false` when something was still alive at the bound, or (Windows, after a clean exit or a
   * failed `taskkill`) when the process table could not be read in time, so the children were
   * not checked.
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
 * Set to `1` to have `kill()` on Windows list the browser's processes after every close (also
 * after a successful `taskkill`), with longer bounds, and report, after a clean exit, as a Node
 * warning with code {@link WINDOWS_CLOSE_DEBUG_WARNING_CODE}, what still named the profile (it
 * is ended either way). Costs one more PowerShell run after a successful `taskkill`, and may
 * wait 20 s and more when PowerShell starts cold.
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
  '  [pscustomobject]@{ p = $_.ProcessId; pp = $_.ParentProcessId;',
  '    t = $(if ($c) { [math]::Floor(($c.ToFileTimeUtc() - 116444736000000000) / 10) } else { 0 });',
  '    c = $_.CommandLine }',
  '})',
  "'T' + (ConvertTo-Json -InputObject $rows -Compress)",
];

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
 * listing showed, then optionally lists the process table again.
 *
 * For each target it gets the process by PID and opens a handle to it (`$p.Handle`), which
 * .NET keeps on the object: from then on every call on that object (`StartTime`,
 * `Stop-Process -InputObject`, `HasExited`) acts on that one process, and Windows cannot give
 * its PID to another while the handle is open. It compares the creation time read through that
 * handle with the listed one and ends the process through the same handle only when they match
 * (within {@link SAME_PROCESS_TOLERANCE_US}). Then it waits, up to `waitMs` in all, for the
 * ended processes to exit, through their handles. It prints one line `K[…]` with
 * `{p, s}` per target ({@link WindowsKillReport}), then, when `list` is set, one line `T[…]`
 * with the table (see {@link parseWindowsProcessList}).
 *
 * Written with cmdlets and property reads where possible, rather than .NET method calls, for
 * Constrained Language Mode; that mode has not been tested.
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
  return [
    "$ErrorActionPreference = 'Stop'",
    `$ids = [long[]]@(${targets.map((t) => String(t.pid)).join(',')})`,
    `$times = [long[]]@(${targets.map((t) => String(t.createdUs)).join(',')})`,
    `$deadline = (Get-Date).AddMilliseconds(${String(Math.max(0, Math.round(waitMs)))})`,
    '$k = @()',
    '$held = @{}',
    'for ($i = 0; $i -lt $ids.Length; $i++) {',
    "  $s = 'gone'",
    '  $p = Get-Process -Id $ids[$i] -ErrorAction SilentlyContinue',
    '  if ($null -ne $p) {',
    '    $pinned = $false',
    '    try {',
    '      $null = $p.Handle',
    '      $pinned = $true',
    '      $t = [math]::Floor(($p.StartTime.ToFileTimeUtc() - 116444736000000000) / 10)',
    "      if ($times[$i] -le 0) { $s = 'unverified' }",
    `      elseif ([math]::Abs($t - $times[$i]) -gt ${String(SAME_PROCESS_TOLERANCE_US)}) { $s = 'reused' }`,
    "      elseif ($p.HasExited) { $s = 'gone' }",
    "      else { Stop-Process -InputObject $p -Force; $held[$i] = $p; $s = 'alive' }",
    '    } catch {',
    "      $s = 'error: ' + $_.Exception.Message",
    "      if ($pinned) { try { if ($p.HasExited) { $s = 'gone' } } catch {} }",
    '    }',
    '  }',
    '  $k += [pscustomobject]@{ p = $ids[$i]; s = $s }',
    '}',
    'try {',
    '  foreach ($i in @($held.Keys)) {',
    '    $p = $held[$i]',
    '    while (-not $p.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 20 }',
    "    if ($p.HasExited) { $k[$i].s = 'exited' }",
    '  }',
    '} catch {}',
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
 * Parses what {@link windowsKillScript} printed: the `K` line (what it did with each target)
 * and the `T` line (the process table). Either is `undefined` when missing or not that JSON
 * (the script failed before printing it).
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
} {
  let killed: WindowsKillReport[] | undefined;
  let processes: WindowsProcess[] | undefined;
  for (const line of output.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (line.startsWith('K')) {
      const rows = parseJsonRows(line.slice(1));
      killed = rows?.flatMap(({ p, s }) =>
        typeof p === 'number' && typeof s === 'string' ? [{ pid: p, status: s }] : [],
      );
    } else if (line.startsWith('T')) {
      processes = parseWindowsProcessList(line.slice(1));
    }
  }
  return { killed, processes };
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

/** How long the teardown's blocking `taskkill /T /F` may take. */
export const WINDOWS_TASKKILL_TIMEOUT_MS = 5_000;

/**
 * Hard cap, from the start of the teardown (before `taskkill`), on the PowerShell runs that a
 * forced close makes when `taskkill /T /F` failed, and that a clean exit makes to check the
 * browser's other processes: none starts, and none runs, past it. Chosen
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
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    options.timeoutMs,
  );
  const elapsedMs = Math.round(now() - started);
  const { killed, processes } = parseWindowsKillOutput(out.stdout);
  const missing =
    (options.list && processes === undefined) || (targets.length > 0 && killed === undefined);
  if (!missing) return { killed, processes, elapsedMs };
  const why =
    out.error ??
    `printed something other than expected (${JSON.stringify(out.stdout.trim().slice(0, 120))})`;
  const tail = out.stderr.trim().replace(/\s+/g, ' ').slice(-300);
  const what = options.list ? 'Get-CimInstance Win32_Process' : 'Stop-Process';
  return {
    killed,
    processes,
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
 * `taskkill /PID <pid> /T /F`, run synchronously: the browser's PID is passed while Node has
 * not seen the browser exit, so libuv still holds the process handle and Windows cannot have
 * given the PID to another program. Blocking keeps it that way until `taskkill` has run, since
 * Node only closes that handle from the event loop. Bounded by {@link WINDOWS_TASKKILL_TIMEOUT_MS}.
 * Returns why it failed, or `undefined`.
 */
function windowsTaskkillTree(pid: number, timeoutMs: number): string | undefined {
  const result = spawnSync(
    windowsSystemTool(process.env, 'taskkill.exe'),
    ['/PID', String(pid), '/T', '/F'],
    { windowsHide: true, stdio: 'ignore', timeout: timeoutMs },
  );
  if (result.error !== undefined) return result.error.message;
  if (result.status !== 0) return `exited with ${String(result.status ?? result.signal)}`;
  return undefined;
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
   * Always list processes, also after a successful `taskkill`, with the longer bounds of
   * {@link WINDOWS_FIRST_LIST_TIMEOUT_MS}, and after a clean exit report what the first listing
   * showed as `leftovers`. Off by default: a forced close then lists only when `taskkill`
   * failed (a clean exit is always listed). `kill()` turns it on when
   * `PRISM_DEBUG_WINDOWS_CLOSE=1`.
   */
  readonly diagnoseCleanExit?: boolean;
  /**
   * Runs `taskkill /PID <pid> /T /F` and returns why it failed, or `undefined`. Called only
   * while Node has not seen the browser exit. Synchronous on purpose (see
   * `windowsTaskkillTree`). Default: `taskkill.exe` from `System32`.
   */
  readonly taskkillTree?: (pid: number, timeoutMs: number) => string | undefined;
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
   * Cap on the PowerShell runs after a failed `taskkill`, from the call. Default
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
   * `clean-exit`: the browser had exited on its own, so it was not killed; what still named
   * its profile was listed and ended (unless `listFailure` says why the table could not be
   * read). `taskkill`: the browser was killed, `taskkill /T /F` (run while it
   * ran) succeeded, so nothing was listed. `listed`: the browser was killed and the process
   * table read (`taskkill` failed, or diagnosing). `list-failed`: the browser was killed (with
   * `taskkill /T /F` while it ran, and through its handle) and a listing was due but the table
   * could not be read, so nothing else was checked.
   * (A clean exit whose listing failed stays `clean-exit`, with `listFailure`.)
   */
  readonly mode: 'clean-exit' | 'taskkill' | 'listed' | 'list-failed';
  /** PIDs alive at the end (the browser's while Node has not seen it exit); empty once gone. */
  readonly remaining: readonly number[];
  /**
   * Why the process table could not be read. With mode `listed`, a later run failed, so what
   * was left after the last kills was not checked by a listing.
   */
  readonly listFailure?: string;
  /** Why `taskkill /T /F` failed (it runs only when the browser had to be killed). */
  readonly taskkillFailure?: string;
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
 *   now, but its other processes are listed and ended as below, within the same budget. The
 *   browser process exits before its network service, GPU process and renderers (a Windows CI
 *   run listed five of them alive after a clean exit, P0-27m), so its exit proves nothing
 *   about them. `diagnoseCleanExit` also reports what the first listing showed (`leftovers`).
 * - Otherwise, while Node has not seen the browser exit (so its PID is still its own):
 *   `taskkill /PID <browser> /T /F`, which reaches the children through their parent PID, then
 *   end the browser through its handle. When `taskkill` succeeded, that is all (`taskkill`
 *   mode): no listing, since a cold PowerShell start (14.4 s logged on CI) would hold
 *   `close()` past short test timeouts.
 * - After a clean exit, when `taskkill` failed, or when diagnosing, read the process table
 *   (PowerShell) and, if
 *   anything besides the browser still names the profile ({@link windowsBrowserTreeRows}), end
 *   it in a second PowerShell run that checks each process's creation time against the listing
 *   through a handle it then kills through ({@link windowsKillScript}), waits for it, and lists
 *   again; at most {@link MAX_WINDOWS_KILL_ROUNDS} such runs, all within
 *   {@link WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS} of the start of the forced close. What the last
 *   listing still shows is reported as remaining. If the table cannot be read in time, nothing
 *   was checked (`list-failed`).
 * - Last, wait until Node has seen the browser exit, on a {@link stallTolerantClock} so a
 *   blocked event loop does not use up `timeoutMs`, letting pending I/O run before reporting it
 *   alive (its exit event may be queued).
 *
 * PID reuse: the browser's PID goes to `taskkill` only while Node holds its handle, and every
 * PowerShell kill goes through a handle whose creation time matched the listing. But
 * `taskkill /T` picks the descendants by their recorded parent PID, and nothing documents that
 * it compares creation times, so assume it does not: a process still running from an earlier,
 * exited parent that had the same PID as the browser, and that process's own descendants,
 * would be ended too. Not tested: a PID cannot be made to be reused on purpose. Windows reuses PIDs, so this is possible though unlikely
 * (`main` had the same exposure before P0-27e, and so has the process-exit hook).
 *
 * Bounds, after the call: `taskkill` blocks for at most {@link WINDOWS_TASKKILL_TIMEOUT_MS}
 * (usually about 0.1 s); then the wait for the browser, at most `timeoutMs` (3 s in `kill()`).
 * PowerShell runs, when due, end by {@link WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS} after the
 * call, and the browser wait does not restart after them. So a forced close resolves within
 * max(8 s, 5 s + `timeoutMs`) (8 s in `kill()`, about 0.2 s usually), plus up to
 * {@link MAX_STALL_CREDIT_MS} only while the event loop is blocked, and never hangs. A clean
 * exit resolves within the same 8 s (one PowerShell run when nothing is left: under 1 s warm;
 * on a cold start that misses the budget, `listFailure` says so). When diagnosing, runs may
 * take until `timeoutMs` + {@link WINDOWS_FIRST_LIST_TIMEOUT_MS}.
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
  const taskkillTree = options.taskkillTree ?? windowsTaskkillTree;
  const yieldIo = options.yieldToIo ?? yieldToIo;
  const diagnose = options.diagnoseCleanExit === true;
  // An exit of the browser process says nothing about its children: Chrome's browser process
  // exits before its network service, GPU process and renderers do (P0-27m), so a clean exit
  // is checked by a listing like a failed taskkill is.
  const cleanExit = browserExited();
  const started = realNow();
  let taskkillFailure: string | undefined;
  if (!cleanExit) {
    // While the browser runs, so /T still finds its children through their parent PID; and
    // checked and called in one synchronous step, so Node cannot release the PID in between.
    taskkillFailure = taskkillTree(browserPid, WINDOWS_TASKKILL_TIMEOUT_MS);
    // Through the handle: harmless if taskkill already ended it, needed if taskkill failed.
    options.killBrowser();
  }

  const clock = stallTolerantClock({ now: realNow });
  const deadline = clock.now() + options.timeoutMs;
  // taskkill /T reached the children through their parent PID while the browser ran: listing
  // too would hold close() on a PowerShell start (seconds when cold). Only diagnosing lists then.
  // After a clean exit nothing has reached the children, so they are always listed.
  const listing = cleanExit || diagnose || taskkillFailure !== undefined;
  const hardDeadline = diagnose
    ? realNow() + options.timeoutMs + WINDOWS_FIRST_LIST_TIMEOUT_MS
    : started + (options.listBudgetMs ?? WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS);
  const terminateFailures = new Map<number, string>();
  let listFailure: string | undefined;
  let listedOnce = false;
  let leftovers: WindowsProcess[] | undefined;
  let remainingTree: number[] = [];
  let targets: WindowsProcess[] = [];
  for (let round = 0; listing; round++) {
    const left = Math.round(hardDeadline - realNow());
    // No time for another run: what the last listing showed is what is left.
    if (left <= 0) {
      if (round === 0) {
        listFailure = `no time was left to list processes after ${cleanExit ? 'the exit' : 'taskkill'}`;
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
      ? 'taskkill'
      : listedOnce
        ? 'listed'
        : 'list-failed';
  return {
    mode,
    remaining: [...(browserExited() ? [] : [browserPid]), ...remainingTree],
    ...(listFailure === undefined ? {} : { listFailure }),
    ...(taskkillFailure === undefined ? {} : { taskkillFailure }),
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
 * @returns `cleared: true` when nothing was left and, after a kill, `taskkill /T /F` succeeded
 *   or the last listing said so.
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
  // A clean exit counts only with a listing: the browser process exits before its children.
  const checked = result.mode === 'taskkill' || result.listFailure === undefined;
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
  const taskkill =
    result.taskkillFailure === undefined
      ? 'taskkill /T /F, run while the browser was alive, ended its children'
      : `taskkill /T /F failed too (${result.taskkillFailure})`;
  const failedTaskkill =
    result.taskkillFailure === undefined
      ? ''
      : `; taskkill /T /F failed (${result.taskkillFailure})`;
  let what: string;
  if (result.mode === 'clean-exit' && result.remaining.length === 0) {
    what = `the browser process exited on its own, but its other processes could not be listed (${result.listFailure ?? 'unknown error'}), so they were not checked`;
  } else if (result.mode === 'list-failed') {
    what = `its processes could not be listed (${result.listFailure ?? 'unknown error'}), so they were not checked (${taskkill}); ${
      result.remaining.length === 0
        ? 'the browser process itself exited'
        : `the browser process itself was still alive ${ms}${stalled}`
    }`;
  } else if (result.remaining.length > 0) {
    what = `browser processes were still alive ${ms}${stalled} (PIDs ${result.remaining.join(', ')})${refused}`;
    if (result.listFailure !== undefined)
      what += `; the last listing failed: ${result.listFailure}`;
    what += failedTaskkill;
  } else {
    what = `what was ended exited, but no listing confirmed that nothing else was left (${result.listFailure ?? 'unknown error'})${failedTaskkill}`;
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

const live = new Set<ChildProcess>();
/** Temporary profiles not removed yet; the exit hook removes what `kill()` did not. */
const liveProfiles = new Set<string>();
let exitHookInstalled = false;

/**
 * Kills the browser and everything it started, without waiting: the POSIX path of `kill()` and
 * the process-exit hook, where only synchronous work runs. On Windows only the hook uses it
 * (`kill()` uses {@link killWindowsBrowserTree}); `taskkill /T` there reaches only children
 * whose browser still runs. Returns why the tree may survive (Windows, `taskkill` failed), or
 * `undefined`.
 */
function killTree(child: ChildProcess): string | undefined {
  // The /T walk has the PID-reuse caveat described at killWindowsBrowserTree.
  if (child.pid === undefined) return undefined;
  const running = child.exitCode === null && child.signalCode === null;
  if (process.platform === 'win32') {
    // No process groups: taskkill /T ends the browser and every child it started.
    if (running) {
      const result = spawnSync(
        windowsSystemTool(process.env, 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'],
        {
          windowsHide: true,
          stdio: 'ignore',
        },
      );
      if (result.status !== 0) {
        child.kill();
        return `taskkill /T /F exited with ${String(result.status ?? result.error?.message)}, so only the browser process itself was killed`;
      }
    }
    return undefined;
  }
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
          // hangs, since on Windows that decision costs a taskkill and a PowerShell run.
          if (!hasExited()) await yieldToIo();
          transport.close();
          const started = monotonicNow();
          const diagnose = process.env[DEBUG_WINDOWS_CLOSE_ENV] === '1';
          const result = await killWindowsBrowserTree({
            browserPid: pid,
            userDataDir,
            browserExited: hasExited,
            killBrowser: () => child.kill(),
            timeoutMs: killWaitMs,
            diagnoseCleanExit: diagnose,
          });
          const elapsedMs = monotonicNow() - started;
          teardown = windowsTeardownReport(result, elapsedMs);
          await removeProfile();
          const report = diagnose ? windowsCleanExitReport(pid, result, elapsedMs) : undefined;
          if (report !== undefined) {
            process.emitWarning(report, { code: WINDOWS_CLOSE_DEBUG_WARNING_CODE });
          }
          return windowsKillOutcome(pid, result, elapsedMs);
        }
        transport.close();
        const partial = killTree(child);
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
