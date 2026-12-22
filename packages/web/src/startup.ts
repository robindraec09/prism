/**
 * Diagnostics for a browser that starts but whose DevTools pipe closes before the first answer
 * (P0-27p). They turn "Browser.getVersion: connection closed" into a specific reason: how the
 * process ended and when, what it printed, whether its installation changed on disk while it
 * started (an updater replacing the app in place), and which other copies of the browser and
 * which updaters were running at that moment.
 *
 * @internal
 */
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { runCommandAsync, type RunCommandAsync } from './launcher.js';

/** Identity of one file: replaced files get a new inode, rewritten ones a new size or time. */
interface FileIdentity {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

/**
 * What a browser installation looks like on disk at one moment, so a change between the launch
 * and a failure can be named. For a macOS app bundle (`….app/Contents/MacOS/<name>`) it also
 * holds the bundle's version and its framework's version folders, which an update changes.
 *
 * @internal
 * @example
 * ```ts
 * import { snapshotInstallation } from './startup.js'; // internal module
 *
 * const before = snapshotInstallation('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
 * before.bundleVersion; // '143.0.7499.40'
 * ```
 */
export interface InstallationSnapshot {
  /** The executable; `undefined` when it could not be read (missing, mid-replacement). */
  readonly executable: FileIdentity | undefined;
  /** The `.app` bundle folder, when the executable is inside one. */
  readonly bundle?: string;
  /** `CFBundleShortVersionString` from the bundle's `Info.plist`, if it is readable as XML. */
  readonly bundleVersion?: string;
  /** The bundle's `Info.plist`, `undefined` when it could not be read. */
  readonly infoPlist?: FileIdentity | undefined;
  /** Version folders of the bundle's frameworks (`Versions/*` except `Current`), sorted. */
  readonly frameworkVersions?: readonly string[];
}

const APP_BUNDLE = /^(.*\.app)[\\/]Contents[\\/]MacOS[\\/][^\\/]+$/;

function identity(path: string): FileIdentity | undefined {
  try {
    const s = statSync(path);
    return { ino: s.ino, size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return undefined;
  }
}

function frameworkVersions(bundle: string): string[] {
  const versions: string[] = [];
  let frameworks: string[];
  try {
    frameworks = readdirSync(join(bundle, 'Contents', 'Frameworks'));
  } catch {
    return versions;
  }
  for (const framework of frameworks) {
    if (!framework.endsWith('.framework')) continue;
    try {
      for (const v of readdirSync(join(bundle, 'Contents', 'Frameworks', framework, 'Versions'))) {
        if (v !== 'Current') versions.push(v);
      }
    } catch {
      // No Versions folder (or it is being replaced): nothing to record.
    }
  }
  return [...new Set(versions)].sort();
}

function plistVersion(path: string): string | undefined {
  try {
    const text = readFileSync(path, 'utf8');
    return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]*)<\/string>/.exec(text)?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Reads what {@link InstallationSnapshot} holds. Synchronous and small (a few `stat` and
 * `readdir` calls); it never throws.
 *
 * @param executablePath - The browser executable.
 * @returns The snapshot.
 *
 * @internal
 * @example
 * ```ts
 * import { installationChange, snapshotInstallation } from './startup.js'; // internal module
 *
 * const before = snapshotInstallation(path);
 * // … the launch fails …
 * console.log(installationChange(before, snapshotInstallation(path)));
 * ```
 */
export function snapshotInstallation(executablePath: string): InstallationSnapshot {
  const executable = identity(executablePath);
  // A symlink to the binary inside a bundle (PRISM_CHROMIUM_PATH) still gets the bundle.
  let real = executablePath;
  try {
    real = realpathSync(executablePath);
  } catch {
    // Missing or mid-replacement: match the path as given.
  }
  const bundle = APP_BUNDLE.exec(real)?.[1];
  if (bundle === undefined) return { executable };
  const plist = join(bundle, 'Contents', 'Info.plist');
  const version = plistVersion(plist);
  return {
    executable,
    bundle,
    ...(version === undefined ? {} : { bundleVersion: version }),
    infoPlist: identity(plist),
    frameworkVersions: frameworkVersions(bundle),
  };
}

function sameFile(a: FileIdentity | undefined, b: FileIdentity | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

function fileChange(what: string, a: FileIdentity | undefined, b: FileIdentity | undefined) {
  if (sameFile(a, b)) return undefined;
  if (b === undefined) return `${what} is gone`;
  if (a === undefined) return `${what} appeared`;
  return `${what} was ${a.ino === b.ino ? 'rewritten' : 'replaced'}`;
}

/**
 * Says how a browser installation changed between two snapshots, or `undefined` if it did not.
 *
 * @param before - Taken just before the launch.
 * @param after - Taken after the failure.
 * @returns For example `bundle version 143.0.7499.40 → 144.0.7559.59; framework versions
 *   143.0.7499.40 → 143.0.7499.40, 144.0.7559.59; the executable was replaced`.
 *
 * @internal
 * @example
 * ```ts
 * import { installationChange } from './startup.js'; // internal module
 *
 * installationChange(
 *   { executable: { ino: 1, size: 10, mtimeMs: 0 } },
 *   { executable: { ino: 2, size: 10, mtimeMs: 5 } },
 * ); // 'the executable was replaced'
 * ```
 */
export function installationChange(
  before: InstallationSnapshot,
  after: InstallationSnapshot,
): string | undefined {
  const changes: string[] = [];
  if (before.bundleVersion !== after.bundleVersion) {
    changes.push(
      `bundle version ${before.bundleVersion ?? 'unreadable'} → ${after.bundleVersion ?? 'unreadable'}`,
    );
  }
  const fa = (before.frameworkVersions ?? []).join(', ');
  const fb = (after.frameworkVersions ?? []).join(', ');
  if (fa !== fb) changes.push(`framework versions ${fa || 'none'} → ${fb || 'none'}`);
  const exe = fileChange('the executable', before.executable, after.executable);
  if (exe !== undefined) changes.push(exe);
  if (before.bundle !== undefined) {
    const plist = fileChange('Info.plist', before.infoPlist, after.infoPlist);
    if (plist !== undefined) changes.push(plist);
  }
  return changes.length === 0 ? undefined : changes.join('; ');
}

/**
 * How the browser process ended, as Node saw it.
 *
 * @internal
 * @example
 * ```ts
 * import type { BrowserExit } from './startup.js'; // internal module
 *
 * const exit: BrowserExit = { code: null, signal: 'SIGKILL', afterMs: 23 };
 * ```
 */
export interface BrowserExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** Milliseconds from the spawn to Node seeing the exit. */
  readonly afterMs: number;
}

/**
 * File names of updater programs of Chrome, Chromium-based browsers and Edge (Keystone / Google
 * Software Update, GoogleUpdater, Microsoft AutoUpdate), matched from the start of a program's
 * file name only, never against its arguments. Linux truncates `comm` to 15 characters, so a
 * prefix is enough.
 */
const UPDATER =
  /^(GoogleUpdater|GoogleSoftwareUpdate|KeystoneAgent|ksinstall|ksadmin|ksfetch|chrome_updater|MicrosoftEdgeUpdate|Microsoft AutoUpdate|Microsoft Update Assistant|msupdate)/i;

/** How long each process listing may take; they run only after a failed launch. */
export const PROCESS_LIST_TIMEOUT_MS = 1_000;

/** `ps` output columns: PID, elapsed time, then the rest of the line. */
function psRows(output: string): { pid: number; etime: string; rest: string }[] {
  const rows: { pid: number; etime: string; rest: string }[] = [];
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    rows.push({ pid: Number(match[1]), etime: match[2] ?? '', rest: match[3] ?? '' });
  }
  return rows;
}

/**
 * Reads the other running copies of the browser and any updater from two `ps` listings, and
 * says only their PIDs, how long they have run, and (updaters) which known updater they are.
 * No command-line argument is ever copied into the result: arguments can hold tokens and
 * passwords, and the result goes into error messages and reports.
 *
 * - A copy is a process whose command line (`ps -o pid= -o etime= -o command=`) is the
 *   executable alone or the executable followed by arguments, and is not a child of a browser
 *   (` --type=`: renderer, GPU, utility processes of the same binary on Linux and Windows).
 * - An updater is a process whose program file name (`ps -o pid= -o etime= -o comm=`, the last
 *   path segment) starts with a name in the updater list; the printed name is that list entry.
 *
 * @param commands - `ps -A -o pid= -o etime= -o command=` output.
 * @param names - `ps -A -o pid= -o etime= -o comm=` output.
 * @param executablePath - The browser executable.
 * @param ownPid - The failed browser's PID, left out.
 * @returns One or two sentences, or `undefined` when there is nothing to say.
 *
 * @internal
 * @example
 * ```ts
 * import { describeProcesses } from './startup.js'; // internal module
 *
 * describeProcesses(' 12 00:03 /opt/chrome --user-data-dir=/tmp/a\n', ' 12 00:03 chrome\n', '/opt/chrome', 99);
 * // 'Other copies of this browser running: 1 (PID 12, up 00:03).'
 * ```
 */
export function describeProcesses(
  commands: string,
  names: string,
  executablePath: string,
  ownPid: number | undefined,
): string | undefined {
  const copies: string[] = [];
  for (const { pid, etime, rest } of psRows(commands)) {
    if (pid === ownPid) continue;
    const isCopy = rest === executablePath || rest.startsWith(`${executablePath} `);
    if (isCopy && !rest.includes(' --type=')) copies.push(`PID ${String(pid)}, up ${etime}`);
  }
  const updaters: string[] = [];
  for (const { pid, etime, rest } of psRows(names)) {
    if (pid === ownPid) continue;
    const name = rest.trim().split(/[\\/]/).at(-1) ?? '';
    const updater = UPDATER.exec(name)?.[1];
    if (updater !== undefined) updaters.push(`PID ${String(pid)} ${updater}, up ${etime}`);
  }
  const parts: string[] = [];
  if (copies.length > 0) {
    parts.push(
      `Other copies of this browser running: ${String(copies.length)} (${copies.slice(0, 5).join('; ')}${copies.length > 5 ? '; …' : ''}).`,
    );
  }
  if (updaters.length > 0) {
    parts.push(
      `Updater processes running: ${updaters.slice(0, 5).join('; ')}${updaters.length > 5 ? '; …' : ''}.`,
    );
  }
  return parts.length === 0 ? undefined : parts.join(' ');
}

/**
 * Lists the other copies of the browser and updaters (POSIX `ps`, two runs; `undefined` on
 * Windows). Each run is bounded by {@link PROCESS_LIST_TIMEOUT_MS}; see
 * {@link describeProcesses} for what is said (never any argument).
 *
 * @param executablePath - The browser executable.
 * @param ownPid - The failed browser's PID.
 * @param run - Injectable command runner, for tests.
 * @returns One sentence, or `undefined`.
 *
 * @internal
 * @example
 * ```ts
 * import { listRelatedProcesses } from './startup.js'; // internal module
 *
 * console.log(await listRelatedProcesses('/usr/bin/chromium', 1234));
 * ```
 */
export async function listRelatedProcesses(
  executablePath: string,
  ownPid: number | undefined,
  run: RunCommandAsync = runCommandAsync,
): Promise<string | undefined> {
  if (process.platform === 'win32') return undefined;
  const list = (column: string): ReturnType<RunCommandAsync> =>
    run('ps', ['-A', '-o', 'pid=', '-o', 'etime=', '-o', `${column}=`], PROCESS_LIST_TIMEOUT_MS);
  const [commands, names] = await Promise.all([list('command'), list('comm')]);
  // Only the runner's own words: ps's stderr is not quoted.
  const failed = commands.error ?? names.error;
  if (failed !== undefined) return `Could not list processes (ps ${failed}).`;
  return describeProcesses(commands.stdout, names.stdout, executablePath, ownPid);
}

/**
 * Everything known about a launch whose DevTools pipe closed before the first answer.
 *
 * @internal
 * @example
 * ```ts
 * import type { StartupFailure } from './startup.js'; // internal module
 *
 * const failure: StartupFailure = { exit: { code: 1, signal: null, afterMs: 25 }, waitedMs: 1000, stderr: '' };
 * ```
 */
export interface StartupFailure {
  /** How the browser exited by itself; `undefined` if it was still running after `waitedMs`. */
  readonly exit: BrowserExit | undefined;
  /** How long the driver waited for the exit after the pipe closed. */
  readonly waitedMs: number;
  /** The end of what the browser wrote to stderr, already masked. */
  readonly stderr: string;
  /** From {@link installationChange}. */
  readonly installationChange?: string;
  /** From {@link listRelatedProcesses}. */
  readonly processes?: string;
}

/**
 * Builds the sentences that follow "…its DevTools connection failed (…)." when the browser
 * closed the pipe: how it ended, what changed on disk, what else ran, and what it printed.
 *
 * @param failure - What was observed.
 * @returns Text starting with a space, ready to append to the message.
 *
 * @internal
 * @example
 * ```ts
 * import { describeStartupFailure } from './startup.js'; // internal module
 *
 * describeStartupFailure({ exit: { code: null, signal: 'SIGKILL', afterMs: 23 }, waitedMs: 1000, stderr: '' });
 * // ' The browser closed it by exiting 23 ms after it was started, killed by signal SIGKILL; it wrote nothing to stderr. …'
 * ```
 */
export function describeStartupFailure(failure: StartupFailure): string {
  const { exit } = failure;
  let text: string;
  if (exit === undefined) {
    text = ` The browser closed it but was still running ${String(failure.waitedMs)} ms later, so it was killed.`;
  } else {
    const how =
      exit.signal === null
        ? `with exit code ${String(exit.code)}`
        : `killed by signal ${exit.signal}`;
    text = ` The browser closed it by exiting ${String(Math.round(exit.afterMs))} ms after it was started, ${how}`;
    text += failure.stderr === '' ? '; it wrote nothing to stderr.' : '.';
  }
  if (failure.installationChange !== undefined) {
    text +=
      ` Its installation changed on disk while it started (${failure.installationChange}):` +
      ' most likely an update replaced the browser in place. Turn off automatic browser updates on this' +
      ' machine, or point executablePath (PRISM_CHROMIUM_PATH) at a copy no updater touches.';
  } else if (exit?.signal === 'SIGKILL' && failure.stderr === '') {
    // macOS kills a process whose code signature no longer matches its files with SIGKILL and
    // no output; that is also what an in-place update in progress looks like.
    text +=
      ' Something outside Prism killed it before it printed anything (the operating system, for' +
      ' example macOS when the app’s files do not match its code signature, or an out-of-memory' +
      ' killer); the installation itself looked unchanged.';
  }
  if (failure.processes !== undefined) text += ` ${failure.processes}`;
  if (failure.stderr !== '') text += ` Browser output:\n${failure.stderr}`;
  return text;
}
