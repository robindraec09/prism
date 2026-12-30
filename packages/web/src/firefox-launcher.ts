import type { ChildProcess } from 'node:child_process';
import { closeSync, openSync, readSync, realpathSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';

import {
  isExecutableFile,
  spawnBrowserProcess,
  type BrowserChannel,
  type BrowserProcess,
  type ChromiumDiscovery,
  type DiscoveryEnv,
} from './launcher.js';

/**
 * Environment variable naming the Firefox executable to launch; used when the `executablePath`
 * launch option is not given.
 *
 * @example
 * ```ts
 * import { FIREFOX_PATH_ENV } from '@prismtest/web';
 *
 * process.env[FIREFOX_PATH_ENV] = '/opt/firefox/firefox';
 * ```
 */
export const FIREFOX_PATH_ENV = 'PRISM_FIREFOX_PATH';

/**
 * Result of {@link findFirefox}: the path, where it came from and every location checked.
 *
 * @example
 * ```ts
 * import type { FirefoxDiscovery } from '@prismtest/web';
 *
 * const show = (d: FirefoxDiscovery) => d.path ?? `not found; looked in ${d.searched.join(', ')}`;
 * ```
 */
export type FirefoxDiscovery = ChromiumDiscovery;

const LINUX_NAMES = ['firefox', 'firefox-esr'];
/** Mozilla's tarball and distribution packages, checked after `PATH`; the snap last. */
const LINUX_FIXED = [
  '/usr/lib/firefox/firefox',
  '/usr/lib/firefox-esr/firefox-esr',
  '/usr/lib64/firefox/firefox',
  '/opt/firefox/firefox',
  '/snap/bin/firefox',
];

/**
 * Standard install locations of Firefox for a platform, most preferred first: release, then
 * ESR (Linux), Developer Edition and Nightly.
 *
 * @param platform - `process.platform` value.
 * @param env - Environment variables (`PATH`, `PROGRAMFILES`, `LOCALAPPDATA`, …).
 * @param home - The user's home directory (macOS per-user applications).
 * @returns Absolute candidate paths; they may not exist.
 *
 * @example
 * ```ts
 * import { firefoxCandidates } from './firefox-launcher.js'; // internal module
 *
 * firefoxCandidates('darwin', {}, '/Users/ada')[0];
 * // '/Applications/Firefox.app/Contents/MacOS/firefox'
 * ```
 */
export function firefoxCandidates(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string[] {
  if (platform === 'darwin') {
    const apps = [
      'Firefox.app/Contents/MacOS/firefox',
      'Firefox Developer Edition.app/Contents/MacOS/firefox',
      'Firefox Nightly.app/Contents/MacOS/firefox',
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
      'Mozilla Firefox\\firefox.exe',
      'Firefox Developer Edition\\firefox.exe',
      'Firefox Nightly\\firefox.exe',
    ];
    return relative.flatMap((rel) => roots.map((root) => `${root}\\${rel}`));
  }
  // POSIX rules whatever the host is, so the Linux list is the same when computed elsewhere.
  const pathDirs = (env['PATH'] ?? '').split(posix.delimiter).filter((dir) => dir !== '');
  const fromPath = LINUX_NAMES.flatMap((name) => pathDirs.map((dir) => posix.join(dir, name)));
  return [...new Set([...fromPath, ...LINUX_FIXED])];
}

/**
 * Finds Firefox to launch. Order: the explicit `executablePath`, then the `PRISM_FIREFOX_PATH`
 * environment variable, then standard install locations ({@link firefoxCandidates}). Nothing
 * is ever downloaded.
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
 * import { findFirefox } from '@prismtest/web';
 *
 * const { path, searched } = findFirefox();
 * if (path === undefined) throw new Error(`No Firefox found. Looked in: ${searched.join(', ')}`);
 * ```
 */
export function findFirefox(
  executablePath?: string,
  discovery: DiscoveryEnv = {},
): FirefoxDiscovery {
  const env = discovery.env ?? process.env;
  if (executablePath !== undefined && executablePath !== '') {
    return { path: executablePath, source: 'option', searched: [executablePath] };
  }
  const fromEnv = env[FIREFOX_PATH_ENV];
  if (fromEnv !== undefined && fromEnv !== '') {
    return { path: fromEnv, source: 'env', searched: [`$${FIREFOX_PATH_ENV}=${fromEnv}`] };
  }
  const isExecutable = discovery.isExecutable ?? isExecutableFile;
  const searched = firefoxCandidates(
    discovery.platform ?? process.platform,
    env,
    discovery.home ?? homedir(),
  );
  const path = searched.find((candidate) => isExecutable(candidate));
  return { path, source: path === undefined ? undefined : 'system', searched };
}

/**
 * Whether `path` starts a snap-packaged Firefox: it resolves into `/snap/`, or it is the small
 * script Ubuntu installs as `/usr/bin/firefox` to run the snap. A snap cannot read the host's
 * temporary folder, so its profile goes under `~/snap/firefox/common` instead.
 *
 * @param path - The executable.
 * @param read - Reads the start of a file and resolves links. Default: the file system.
 * @returns `true` for a snap.
 *
 * @example
 * ```ts
 * import { isSnapFirefox } from './firefox-launcher.js'; // internal module
 *
 * isSnapFirefox('/snap/bin/firefox'); // true
 * ```
 */
export function isSnapFirefox(
  path: string,
  read: { realpath(path: string): string; head(path: string): string } = {
    realpath: (p) => realpathSync(p),
    head: readHead,
  },
): boolean {
  if (path.startsWith('/snap/')) return true;
  try {
    if (read.realpath(path).startsWith('/snap/')) return true;
    const head = read.head(path);
    return head.startsWith('#!') && /\/snap\/bin\/firefox|snap run firefox/.test(head);
  } catch {
    return false;
  }
}

function readHead(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(512);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString('latin1');
  } finally {
    closeSync(fd);
  }
}

/**
 * Inputs to {@link firefoxArgs}.
 *
 * @example
 * ```ts
 * import type { FirefoxArgsOptions } from './firefox-launcher.js'; // internal module
 *
 * const opts: FirefoxArgsOptions = { profileDir: '/tmp/prism-firefox-1', headless: true };
 * ```
 */
export interface FirefoxArgsOptions {
  readonly profileDir: string;
  readonly headless: boolean;
  /** Initial window size (headed) in CSS pixels. */
  readonly windowSize?: { readonly width: number; readonly height: number };
  /** Extra arguments, before the initial URL. */
  readonly extraArgs?: readonly string[];
  /** Default: `process.platform`. */
  readonly platform?: NodeJS.Platform;
}

/**
 * Builds Firefox's command line: WebDriver BiDi on a free local port (Firefox prints the
 * endpoint on stderr), the fresh profile, no connection to an already running Firefox. On
 * Windows `--wait-for-browser` keeps Firefox's launcher process alive until the browser
 * process exits, so the process Prism started is the root of the whole browser tree.
 *
 * @param options - Profile folder, headless mode and extras.
 * @returns Arguments, ending with the initial URL `about:blank`.
 *
 * @example
 * ```ts
 * import { firefoxArgs } from './firefox-launcher.js'; // internal module
 *
 * firefoxArgs({ profileDir: '/tmp/p', headless: true, platform: 'linux' });
 * // ['--remote-debugging-port=0', '--profile', '/tmp/p', '--no-remote', '--new-instance', '--headless', 'about:blank']
 * ```
 */
export function firefoxArgs(options: FirefoxArgsOptions): string[] {
  const args = [
    '--remote-debugging-port=0',
    '--profile',
    options.profileDir,
    '--no-remote',
    '--new-instance',
  ];
  if (options.headless) args.push('--headless');
  if ((options.platform ?? process.platform) === 'win32') args.push('--wait-for-browser');
  if (options.windowSize !== undefined) {
    args.push(
      '--width',
      String(options.windowSize.width),
      '--height',
      String(options.windowSize.height),
    );
  }
  args.push(...(options.extraArgs ?? []), 'about:blank');
  return args;
}

/** A Firefox preference value. */
export type FirefoxPref = string | number | boolean;

/**
 * Preferences of every Prism profile, written to its `user.js` (the user's `prefs` override
 * them). They keep runs repeatable and quiet: no first-run, default-browser or session-restore
 * UI, no updates, telemetry, studies, remote settings, safe browsing or captive-portal checks
 * (each would reach the network in the background), no slow-script or hang dialogs, popups
 * allowed (like Chromium's `--disable-popup-blocking`) and downloads kept inside the profile,
 * which `close()` removes (the session also denies them, where Firefox supports it).
 * Firefox's remote agent adds its own recommended preferences on top.
 *
 * @param profileDir - The profile folder, for the download folder.
 * @returns Preference names and values.
 *
 * @example
 * ```ts
 * import { firefoxPrefs } from './firefox-launcher.js'; // internal module
 *
 * firefoxPrefs('/tmp/p')['browser.shell.checkDefaultBrowser']; // false
 * ```
 */
export function firefoxPrefs(profileDir: string): Record<string, FirefoxPref> {
  return {
    // First run, default browser, restore and quit prompts.
    'browser.shell.checkDefaultBrowser': false,
    'browser.startup.page': 0,
    'browser.startup.homepage': 'about:blank',
    'browser.startup.homepage_override.mstone': 'ignore',
    'startup.homepage_welcome_url': 'about:blank',
    'startup.homepage_welcome_url.additional': '',
    'browser.aboutwelcome.enabled': false,
    'trailhead.firstrun.didSeeAboutWelcome': true,
    'browser.sessionstore.resume_from_crash': false,
    'toolkit.startup.max_resumed_crashes': -1,
    'browser.warnOnQuit': false,
    'browser.tabs.warnOnClose': false,
    'browser.tabs.warnOnOpen': false,
    'browser.translations.automaticallyPopup': false,
    'browser.uitour.enabled': false,
    'browser.newtabpage.enabled': false,
    // Background network traffic.
    'app.update.disabledForTesting': true,
    'app.update.auto': false,
    'app.update.url': '',
    'app.update.checkInstallTime': false,
    'app.normandy.enabled': false,
    'app.normandy.api_url': '',
    'app.shield.optoutstudies.enabled': false,
    'messaging-system.rsexperimentloader.enabled': false,
    'datareporting.policy.dataSubmissionEnabled': false,
    'datareporting.policy.dataSubmissionPolicyBypassNotification': true,
    'datareporting.healthreport.uploadEnabled': false,
    'toolkit.telemetry.enabled': false,
    // No server at all: a host name, even a reserved one, would still cost a DNS query.
    'toolkit.telemetry.server': '',
    'services.settings.server': 'data:,#remote-settings-dummy/v1',
    'browser.safebrowsing.malware.enabled': false,
    'browser.safebrowsing.phishing.enabled': false,
    'browser.safebrowsing.downloads.enabled': false,
    'browser.safebrowsing.blockedURIs.enabled': false,
    'browser.safebrowsing.provider.mozilla.updateURL': '',
    'browser.search.update': false,
    'extensions.update.enabled': false,
    'extensions.getAddons.cache.enabled': false,
    'extensions.blocklist.enabled': false,
    'media.gmp-manager.updateEnabled': false,
    'media.gmp-manager.url': '',
    'media.gmp-gmpopenh264.autoupdate': false,
    'media.gmp-gmpopenh264.enabled': false,
    'media.gmp-widevinecdm.autoupdate': false,
    'media.gmp-widevinecdm.enabled': false,
    'browser.translations.enable': false,
    'network.dns.disablePrefetch': true,
    'network.prefetch-next': false,
    'network.captive-portal-service.enabled': false,
    'network.connectivity-service.enabled': false,
    'network.http.speculative-parallel-limit': 0,
    'browser.ping-centre.telemetry': false,
    // Test behaviour.
    'dom.disable_open_during_load': false,
    'dom.max_script_run_time': 0,
    'dom.max_chrome_script_run_time': 0,
    'dom.ipc.reportProcessHangs': false,
    'hangmonitor.timeout': 0,
    'browser.download.folderList': 2,
    'browser.download.dir': join(profileDir, 'downloads'),
    'browser.download.useDownloadDir': true,
    'browser.download.always_ask_before_handling_new_types': false,
  };
}

/**
 * A `user.js` file setting `prefs`.
 *
 * @param prefs - Preference names and values.
 * @returns The file's text.
 *
 * @example
 * ```ts
 * import { userJs } from './firefox-launcher.js'; // internal module
 *
 * userJs({ 'browser.startup.page': 0 }); // 'user_pref("browser.startup.page", 0);\n'
 * ```
 */
export function userJs(prefs: Readonly<Record<string, FirefoxPref>>): string {
  return Object.entries(prefs)
    .map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});\n`)
    .join('');
}

/** The line Firefox prints on stderr once its WebDriver BiDi server listens. */
const ENDPOINT_LINE = /WebDriver BiDi listening on (ws:\/\/[^\s]+)/;

/**
 * The channel of a Firefox process before its WebSocket is open: watches its stderr for the
 * WebDriver BiDi endpoint. `close()` stops watching.
 *
 * @example
 * ```ts
 * import type { BidiEndpointWatcher } from './firefox-launcher.js'; // internal module
 *
 * declare const watcher: BidiEndpointWatcher;
 * const url = await watcher.endpoint(AbortSignal.timeout(30_000)); // 'ws://127.0.0.1:41257'
 * ```
 */
export interface BidiEndpointWatcher extends BrowserChannel {
  /**
   * Resolves with the endpoint URL Firefox printed (`ws://127.0.0.1:<port>`); rejects when
   * Firefox exits or closes stderr first, when the watcher is closed, or when `signal` aborts.
   */
  endpoint(signal?: AbortSignal): Promise<string>;
}

/**
 * Watches a Firefox process's stderr for the WebDriver BiDi endpoint.
 *
 * @param child - The spawned process, stderr piped.
 * @returns The watcher.
 *
 * @example
 * ```ts
 * import { watchBidiEndpoint } from './firefox-launcher.js'; // internal module
 *
 * const watcher = watchBidiEndpoint(child);
 * const url = await watcher.endpoint();
 * ```
 */
export function watchBidiEndpoint(
  child: Pick<ChildProcess, 'stderr' | 'once' | 'off'>,
): BidiEndpointWatcher {
  let text = '';
  let found: string | undefined;
  let failure: Error | undefined;
  const waiters = new Set<{ resolve: (url: string) => void; reject: (err: Error) => void }>();
  const settle = (): void => {
    for (const waiter of [...waiters]) {
      if (found !== undefined) waiter.resolve(found);
      else if (failure !== undefined) waiter.reject(failure);
      else continue;
      waiters.delete(waiter);
    }
  };
  const stop = (): void => {
    child.stderr?.off('data', onData);
    child.stderr?.off('close', onEnd);
    child.off('exit', onEnd);
  };
  const fail = (err: Error): void => {
    if (found !== undefined || failure !== undefined) return;
    failure = err;
    stop();
    settle();
  };
  const onData = (chunk: Buffer | string): void => {
    // Keep a bounded window: the line is short and comes early.
    text = (text + chunk.toString()).slice(-8_192);
    const match = ENDPOINT_LINE.exec(text);
    if (match?.[1] === undefined) return;
    found = match[1];
    stop();
    settle();
  };
  const onEnd = (): void =>
    fail(new Error('Firefox exited before its WebDriver BiDi server started listening'));
  child.stderr?.on('data', onData);
  child.stderr?.once('close', onEnd);
  child.once('exit', onEnd);
  if (child.stderr === null || child.stderr === undefined) {
    fail(new Error('Firefox was started without a stderr pipe'));
  }
  return {
    close: () => fail(new Error('the launch was given up')),
    endpoint(signal) {
      if (found !== undefined) return Promise.resolve(found);
      if (failure !== undefined) return Promise.reject(failure);
      if (signal?.aborted === true) return Promise.reject(signal.reason as Error);
      return new Promise<string>((resolve, reject) => {
        const onAbort = (): void => {
          waiters.delete(waiter);
          reject(signal?.reason as Error);
        };
        const waiter = {
          resolve: (url: string) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(url);
          },
          reject: (err: Error) => {
            signal?.removeEventListener('abort', onAbort);
            reject(err);
          },
        };
        waiters.add(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}

/**
 * Options for {@link launchFirefoxProcess}.
 *
 * @example
 * ```ts
 * import type { FirefoxProcessOptions } from './firefox-launcher.js'; // internal module
 *
 * const opts: FirefoxProcessOptions = { executablePath: '/usr/bin/firefox', headless: true };
 * ```
 */
export interface FirefoxProcessOptions {
  readonly executablePath: string;
  readonly headless: boolean;
  readonly windowSize?: { readonly width: number; readonly height: number };
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** Preferences written to `user.js` after Prism's own ({@link firefoxPrefs}). */
  readonly prefs?: Readonly<Record<string, FirefoxPref>>;
  /** How long `kill()` waits for the process tree to clear. */
  readonly killWaitMs?: number;
  /** Home folder, for a snap's profile root. Default: `os.homedir()`. */
  readonly home?: string;
}

/**
 * Starts Firefox with a fresh temporary profile and WebDriver BiDi on a free local port, with
 * the same process teardown as Chromium ({@link spawnBrowserProcess}). The caller reads the
 * endpoint from `transport.endpoint()`, opens a WebSocket to it and must call `kill()` at the
 * end. The crash reporter is turned off (`MOZ_CRASHREPORTER_DISABLE=1`), so no crash helper
 * outlives the browser.
 *
 * @param options - Executable, headless mode and extras.
 * @returns The running process.
 * @throws Error when the executable cannot be started.
 *
 * @example
 * ```ts
 * import { launchFirefoxProcess } from './firefox-launcher.js'; // internal module
 *
 * const firefox = await launchFirefoxProcess({ executablePath: '/usr/bin/firefox', headless: true });
 * const url = await firefox.transport.endpoint(AbortSignal.timeout(30_000));
 * // … WebDriver BiDi at `${url}/session` …
 * await firefox.kill();
 * ```
 */
export async function launchFirefoxProcess(
  options: FirefoxProcessOptions,
): Promise<BrowserProcess<BidiEndpointWatcher>> {
  const snap = process.platform === 'linux' && isSnapFirefox(options.executablePath);
  return spawnBrowserProcess(
    {
      executablePath: options.executablePath,
      profilePrefix: 'prism-firefox-',
      ...(snap
        ? { profileRoot: join(options.home ?? homedir(), 'snap', 'firefox', 'common', 'prism') }
        : {}),
      prepareProfile: (dir) =>
        writeFile(join(dir, 'user.js'), userJs({ ...firefoxPrefs(dir), ...options.prefs })),
      args: (profileDir) =>
        firefoxArgs({
          profileDir,
          headless: options.headless,
          ...(options.windowSize === undefined ? {} : { windowSize: options.windowSize }),
          ...(options.args === undefined ? {} : { extraArgs: options.args }),
        }),
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { MOZ_CRASHREPORTER_DISABLE: '1', MOZ_REMOTE_SETTINGS_DEVTOOLS: '1', ...options.env },
      ...(options.killWaitMs === undefined ? {} : { killWaitMs: options.killWaitMs }),
    },
    (child) => watchBidiEndpoint(child),
  );
}
