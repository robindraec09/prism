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
   * kills it and its process group, waits (bounded) until no process of the group is alive,
   * and removes the temporary profile. Never hangs: when the bound expires it resolves anyway,
   * with `cleared: false` and a warning. Idempotent: later calls return the first outcome.
   */
  kill(graceMs?: number): Promise<KillOutcome>;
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
   * is the whole process group (zombies do not count); on Windows it is the browser process
   * itself after `taskkill /T /F` succeeded, which is as far as Node can see the tree. `false`
   * when something was still alive at the bound, or when `taskkill` failed and the tree could
   * not be killed as a whole.
   *
   * Not covered: Chrome's `chrome_crashpad_handler` runs in a process group of its own, so
   * neither the group kill nor this check reaches it. It exits by itself within about 2 s of
   * the browser. No flag we found stops it from starting: with `--disable-crash-reporter` and
   * `--disable-breakpad`, Chrome for Testing 153 on Linux still started two handlers. On Linux
   * its database is outside the profile (`~/.config/<channel>/Crash Reports`); on macOS and
   * Windows Chrome keeps it in `<userDataDir>/Crashpad` (not checked on those systems), where a
   * late write can race the profile's removal. A profile that survives removal is retried by
   * the exit hook.
   */
  readonly cleared: boolean;
  /** Set when `cleared` is `false`: what was still alive (PIDs on POSIX, when they can be listed) and for how long. */
  readonly warning?: string;
}

/** How long `kill()` waits, after the kill, for the process group to empty. */
export const DEFAULT_KILL_WAIT_MS = 3_000;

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
 * Kills the browser and everything it started. Returns why the tree may survive (Windows,
 * `taskkill` failed), or `undefined`.
 */
function killTree(child: ChildProcess): string | undefined {
  if (child.pid === undefined) return undefined;
  const running = child.exitCode === null && child.signalCode === null;
  if (process.platform === 'win32') {
    // No process groups: taskkill /T ends the browser and every child it started.
    if (running) {
      const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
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
  // What "the tree is still alive" means: on POSIX any live member of the browser's process
  // group (it leads one, spawned detached); on Windows the browser process itself, since Node
  // cannot list the children that taskkill /T ended. On POSIX each probe sends the group a
  // fresh SIGKILL, which also kills a child forked while the first kill was being delivered
  // (see posixGroupAlive). Members are listed only once Node has reaped the browser: until
  // then the tree counts as alive anyway, so a listing (a `ps` run off Linux) would be wasted.
  const treeAlive = async (): Promise<boolean> => {
    if (pid === undefined) return false;
    if (process.platform === 'win32') return !hasExited();
    if (!hasExited()) {
      signalGroup(pid, { signal: 'SIGKILL' });
      return true;
    }
    return posixGroupAliveAsync(pid, { signal: 'SIGKILL' });
  };
  let killing: Promise<KillOutcome> | undefined;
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
        const partial = killTree(child);
        // SIGKILL (and TerminateProcess) only start the teardown: renderers, the GPU process
        // and the zygote may still be running when the call returns, so wait for the group to
        // empty. `!hasExited()` also keeps the wait going until Node has reaped the browser,
        // so `exited` has resolved by the time this returns.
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
