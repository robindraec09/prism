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
   * kills it and its process tree (POSIX: its process group; Windows: every process naming its
   * profile, see {@link killWindowsBrowserTree}), waits (bounded) until none of them is alive,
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
   * is the whole process group (zombies do not count). On Windows it is every process whose
   * command line names the browser's profile folder, and their children, found in the process
   * table (`Get-CimInstance Win32_Process`) even after the browser itself exited, plus the
   * browser process as Node sees it; see {@link killWindowsBrowserTree}. `false` when something
   * was still alive at the bound, or (Windows) when the process table could not be read.
   *
   * Not covered on POSIX: Chrome's `chrome_crashpad_handler` runs in a process group of its own,
   * so neither the group kill nor this check reaches it. It exits by itself within about 2 s of
   * the browser. No flag we found stops it from starting: with `--disable-crash-reporter` and
   * `--disable-breakpad`, Chrome for Testing 153 on Linux still started two handlers. On Linux
   * its database is outside the profile (`~/.config/<channel>/Crash Reports`); on macOS Chrome
   * keeps it in `<userDataDir>/Crashpad` (not checked there), where a late write can race the
   * profile's removal. On Windows the handler names the profile on its command line, so it is
   * part of the tree. A profile that survives removal is retried by the exit hook.
   */
  readonly cleared: boolean;
  /** Set when `cleared` is `false`: what was still alive (PIDs, when they can be listed) and for how long. */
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
 * One row of the Windows process table, as {@link listWindowsProcesses} reads it.
 *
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
 * Prints every process as compact JSON: PID, parent PID, creation time (µs since the epoch,
 * which fits a double exactly) and command line. Windows PowerShell 5.1 ships with every
 * supported Windows; `Get-CimInstance Win32_Process` is its documented replacement for the
 * deprecated (and on recent Windows removed) `wmic`.
 */
const WINDOWS_PROCESS_LIST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
  'Get-CimInstance -ClassName Win32_Process | ForEach-Object {',
  '  $c = $_.CreationDate',
  '  [pscustomobject]@{ p = $_.ProcessId; pp = $_.ParentProcessId;',
  '    t = $(if ($c) { [math]::Floor(($c.ToFileTimeUtc() - 116444736000000000) / 10) } else { 0 });',
  '    c = $_.CommandLine }',
  '} | ConvertTo-Json -Compress',
].join('\n');

/**
 * Parses what {@link WINDOWS_PROCESS_LIST_SCRIPT} printed: a JSON array of `{p, pp, t, c}`, or
 * a single object when only one process matched (`ConvertTo-Json` unwraps one-element arrays).
 * Rows without a numeric PID are skipped.
 *
 * @param output - What PowerShell printed.
 * @returns The processes, or `undefined` when the output is not that JSON.
 *
 * @example
 * ```ts
 * import { parseWindowsProcessList } from './launcher.js'; // internal module
 *
 * parseWindowsProcessList('[{"p":812,"pp":4,"t":0,"c":"chrome.exe"}]');
 * // [{ pid: 812, ppid: 4, createdUs: 0, commandLine: 'chrome.exe' }]
 * ```
 */
export function parseWindowsProcessList(output: string): WindowsProcess[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.replace(/^\uFEFF/, '').trim());
  } catch {
    return undefined;
  }
  const rows: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
  if (rows.some((row) => typeof row !== 'object' || row === null)) return undefined;
  const processes: WindowsProcess[] = [];
  for (const row of rows as Record<string, unknown>[]) {
    const { p, pp, t, c } = row;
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

/**
 * Runs a command without blocking and resolves to its stdout, or `undefined` if it could not
 * be run, failed or timed out. Injectable so the Windows teardown can be tested anywhere.
 *
 * @example
 * ```ts
 * import type { RunCommandAsync } from './launcher.js'; // internal module
 *
 * const fake: RunCommandAsync = () => Promise.resolve('[]');
 * ```
 */
export type RunCommandAsync = (
  file: string,
  args: readonly string[],
) => Promise<string | undefined>;

/** How long one process listing may take (PowerShell starts in 0.3–2 s on a busy runner). */
const WINDOWS_LIST_TIMEOUT_MS = 10_000;

const runCommandAsync: RunCommandAsync = (file, args) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        timeout: WINDOWS_LIST_TIMEOUT_MS,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout) => resolve(err === null ? stdout : undefined),
    );
  });

/** Windows PowerShell by its full path, so a `powershell.exe` earlier on PATH is not run. */
function windowsPowerShell(env: Readonly<Record<string, string | undefined>>): string {
  const root = env['SystemRoot'] ?? env['SYSTEMROOT'] ?? 'C:\\Windows';
  return `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

/**
 * Every process on this Windows machine with its parent and command line, from
 * `Get-CimInstance Win32_Process` (Windows PowerShell). Node has no API for this.
 *
 * @param run - Runs PowerShell; tests pass fakes.
 * @param env - Environment, for `SystemRoot`.
 * @returns The process table, or `undefined` when PowerShell could not be run, failed, timed out
 *   or printed something else.
 *
 * @example
 * ```ts
 * import { listWindowsProcesses } from './launcher.js'; // internal module
 *
 * const table = await listWindowsProcesses();
 * ```
 */
export async function listWindowsProcesses(
  run: RunCommandAsync = runCommandAsync,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<WindowsProcess[] | undefined> {
  const output = await run(windowsPowerShell(env), [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    WINDOWS_PROCESS_LIST_SCRIPT,
  ]);
  return output === undefined ? undefined : parseWindowsProcessList(output);
}

/**
 * The PIDs of a launched browser's process tree in a Windows process table: every process whose
 * command line names the browser's temporary profile folder, and every process started by one
 * of those (transitively). Ordered as in the table.
 *
 * Why the profile folder: Windows has no process groups, and a child's parent PID is never
 * updated, so once the browser has exited its children are no longer reachable from it
 * (`taskkill /T` then finds nothing). Chrome passes `--user-data-dir` to every child process it
 * starts (renderers, GPU, utility, the crash handler), so the folder, whose name `mkdtemp` made
 * unique, finds them with or without their parent. The folder is matched by its last segment
 * (`prism-chromium-XXXXXX`), case-insensitively and between path separators, quotes, spaces or
 * the end, because Chrome may pass the long form of a path given in 8.3 form (`RUNNER~1`).
 *
 * A child found through its parent PID must have started no earlier than that parent, so a
 * process whose parent PID was reused by one of ours is not taken for its child.
 *
 * @param table - The process table ({@link listWindowsProcesses}).
 * @param userDataDir - The browser's profile folder.
 * @returns PIDs of the tree, the browser included while it runs.
 *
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
      if (parentCreated !== undefined && row.createdUs >= parentCreated) {
        created.set(row.pid, row.createdUs);
        grew = true;
      }
    }
  }
  return table.filter((row) => created.has(row.pid)).map((row) => row.pid);
}

/**
 * Whether a Windows PID is in use: `process.kill(pid, 0)` opens the process and checks its exit
 * code. EPERM (a process we may not open) counts as alive. A PID that Windows has given to a
 * new process also counts as alive, so this is only used between process listings, which tell
 * our processes apart by their command line.
 */
function windowsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Ends a Windows process (`TerminateProcess`); one that is already gone is ignored. */
function windowsTerminate(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Exited since it was listed.
  }
}

/**
 * Inputs of {@link killWindowsBrowserTree}. Everything that touches the system is injected, so
 * the Windows teardown runs in unit tests on any host.
 *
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
  /** Reads the process table; `undefined` when it cannot. Default {@link listWindowsProcesses}. */
  readonly list?: () => Promise<WindowsProcess[] | undefined>;
  /** Ends a process by PID. Default `process.kill(pid, 'SIGKILL')` (`TerminateProcess`). */
  readonly terminate?: (pid: number) => void;
  /** Whether a PID is in use. Default `process.kill(pid, 0)`. */
  readonly pidAlive?: (pid: number) => boolean;
  /** How long to wait for the tree to go, counted from the call. */
  readonly timeoutMs: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * What {@link killWindowsBrowserTree} saw.
 *
 * @example
 * ```ts
 * import type { WindowsTreeKillResult } from './launcher.js'; // internal module
 *
 * const r: WindowsTreeKillResult = { listed: true, remaining: [] };
 * ```
 */
export interface WindowsTreeKillResult {
  /** `false` when the process table could not be read at all; only the browser was killed. */
  readonly listed: boolean;
  /**
   * PIDs of the tree alive at the last look (the browser's while Node has not seen it exit);
   * empty once the tree is gone.
   */
  readonly remaining: readonly number[];
}

/**
 * Kills a launched browser and every process of its tree on Windows, and resolves once the
 * process table shows none of them (bounded). Steps, repeated until a listing finds nothing:
 *
 * 1. Read the process table and find the tree ({@link windowsBrowserTree}): by profile folder,
 *    so children whose browser already exited are still found.
 * 2. End the browser through its handle and every other process of the tree by PID
 *    (`TerminateProcess`). A PID is ended only right after a listing showed it naming our
 *    profile, the same window `taskkill /T` itself has between its snapshot and its kills.
 * 3. Poll, without spawning anything, until those PIDs are free and Node has seen the browser
 *    exit; then list again, which catches a child started between the listing and the kill and
 *    tells a PID that Windows reused for another program apart from ours.
 *
 * The listing right after a clean `Browser.close` usually finds nothing, so a clean close costs
 * one listing. Once `timeoutMs` has passed, one last listing decides; a listing may overrun the
 * bound by its own duration (at most 10 s, its timeout), so this never hangs.
 *
 * @param options - Browser, bound and injectable system calls.
 * @returns Whether the table could be read, and what was still alive at the end.
 *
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
  const now = options.now ?? monotonicNow;
  const list = options.list ?? (() => listWindowsProcesses());
  const terminate = options.terminate ?? windowsTerminate;
  const pidAlive = options.pidAlive ?? windowsPidAlive;
  const deadline = now() + options.timeoutMs;
  const wait = (alive: () => boolean): Promise<boolean> =>
    waitUntilGone(alive, {
      timeoutMs: Math.max(0, deadline - now()),
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
      now,
    });
  /** What is alive: the tree's PIDs, plus the browser while Node has not seen it exit. */
  const alive = (tree: readonly number[]): number[] => {
    const left = tree.filter((pid) => pid !== options.browserPid || !options.browserExited());
    return options.browserExited() || left.includes(options.browserPid)
      ? left
      : [options.browserPid, ...left];
  };
  let tree: number[] | undefined;
  for (;;) {
    const table = await list();
    if (table === undefined) {
      if (tree !== undefined) {
        // Readable a moment ago: report what the PIDs of the last listing say.
        return { listed: true, remaining: alive(tree.filter(pidAlive)) };
      }
      // Nothing to find the children with: end the browser, wait for it, and say so.
      if (!options.browserExited()) options.killBrowser();
      await wait(() => !options.browserExited());
      return { listed: false, remaining: alive([]) };
    }
    const first = tree === undefined;
    tree = windowsBrowserTree(table, options.userDataDir);
    if (alive(tree).length === 0) return { listed: true, remaining: [] };
    if (!first && now() >= deadline) return { listed: true, remaining: alive(tree) };
    // The browser first, so it starts no new children, and only through its handle: its PID
    // may already belong to another program once Node has seen it exit.
    if (!options.browserExited()) options.killBrowser();
    for (const pid of tree) if (pid !== options.browserPid) terminate(pid);
    const killed = tree;
    await wait(() => !options.browserExited() || killed.some(pidAlive));
  }
}

/**
 * Turns what {@link killWindowsBrowserTree} saw into the result of `kill()`.
 *
 * @param pid - The browser's PID.
 * @param result - What the teardown saw.
 * @param elapsedMs - How long the teardown took.
 * @returns `cleared: true` only when the process table was read and showed none of the tree.
 *
 * @example
 * ```ts
 * import { windowsKillOutcome } from './launcher.js'; // internal module
 *
 * windowsKillOutcome(9400, { listed: true, remaining: [] }, 120); // { cleared: true }
 * ```
 */
export function windowsKillOutcome(
  pid: number,
  result: WindowsTreeKillResult,
  elapsedMs: number,
): KillOutcome {
  const prefix = `Browser ${String(pid)} did not shut down cleanly: `;
  if (!result.listed) {
    const browser =
      result.remaining.length === 0
        ? 'the browser process itself exited'
        : `the browser process itself was still alive ${Math.round(elapsedMs)} ms after the kill`;
    return {
      cleared: false,
      warning: `${prefix}its child processes could not be listed (Windows PowerShell Get-CimInstance Win32_Process failed), so only the browser process was killed and waited for; ${browser}.`,
    };
  }
  if (result.remaining.length === 0) return { cleared: true };
  return {
    cleared: false,
    warning: `${prefix}browser processes were still alive ${Math.round(elapsedMs)} ms after the kill (PIDs ${result.remaining.join(', ')}).`,
  };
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
  // What "the tree is still alive" means on POSIX: any live member of the browser's process
  // group (it leads one, spawned detached). Windows has its own teardown (killWindowsBrowserTree).
  // Each probe sends the group a fresh SIGKILL, which also kills a child forked while the first kill was being delivered
  // (see posixGroupAlive). Members are listed only once Node has reaped the browser: until
  // then the tree counts as alive anyway, so a listing (a `ps` run off Linux) would be wasted.
  const treeAlive = async (): Promise<boolean> => {
    if (pid === undefined) return false;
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
        if (process.platform === 'win32' && pid !== undefined) {
          const started = monotonicNow();
          const result = await killWindowsBrowserTree({
            browserPid: pid,
            userDataDir,
            browserExited: hasExited,
            killBrowser: () => child.kill(),
            timeoutMs: killWaitMs,
          });
          const elapsedMs = monotonicNow() - started;
          await removeProfile();
          return windowsKillOutcome(pid, result, elapsedMs);
        }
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
