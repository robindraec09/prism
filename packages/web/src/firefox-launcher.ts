/**
 * Firefox discovery and process start for the Firefox driver (WEB-2, P1-21): where Firefox is
 * installed, its flags and profile preferences, and the WebDriver BiDi address it prints.
 * Process ownership (process group or Windows tree walk, exit hook, profile removal) is the
 * shared launcher's ({@link startBrowserProcess}).
 */
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';

import {
  startBrowserProcess,
  type ChromiumDiscovery,
  type DiscoveryEnv,
  type SpawnedBrowser,
} from './launcher.js';

/**
 * Environment variable naming the Firefox executable to launch; used when the
 * `executablePath` launch option is not given.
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
 * Result of {@link findFirefox}: the same shape as Chromium discovery.
 *
 * @example
 * ```ts
 * import type { FirefoxDiscovery } from '@prismtest/web';
 *
 * const show = (d: FirefoxDiscovery) => d.path ?? `not found; looked in ${d.searched.join(', ')}`;
 * ```
 */
export type FirefoxDiscovery = ChromiumDiscovery;

const LINUX_NAMES = ['firefox', 'firefox-esr', 'firefox-developer-edition', 'firefox-nightly'];

/**
 * Standard install locations of Firefox for a platform, most preferred first: release, then
 * ESR, Developer Edition and Nightly.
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
  const pathDirs = (env['PATH'] ?? '').split(posix.delimiter).filter((dir) => dir !== '');
  const fixed = [
    '/usr/lib/firefox/firefox',
    '/usr/lib/firefox-esr/firefox-esr',
    '/opt/firefox/firefox',
  ];
  const fromPath = LINUX_NAMES.flatMap((name) => pathDirs.map((dir) => posix.join(dir, name)));
  return [...new Set([...fromPath, ...fixed])];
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

/**
 * Whether a Linux path is Ubuntu's snap Firefox (the binary under `/snap`, or the
 * `/usr/bin/firefox` wrapper script that starts it). Snap confinement gives Firefox its own
 * `/tmp`, so it cannot open the temporary profile the driver makes; discovery skips it.
 *
 * @param path - A candidate executable.
 * @returns `true` for the snap package.
 *
 * @example
 * ```ts
 * import { isSnapFirefox } from './firefox-launcher.js'; // internal module
 *
 * isSnapFirefox('/snap/bin/firefox'); // true
 * ```
 */
export function isSnapFirefox(path: string): boolean {
  if (path.startsWith('/snap/')) return true;
  try {
    if (realpathSync(path).startsWith('/snap/')) return true;
    const head = readFileSync(path).subarray(0, 1024).toString('latin1');
    return head.startsWith('#!') && head.includes('/snap/');
  } catch {
    return false;
  }
}

/**
 * Finds Firefox. Order: the explicit `executablePath`, then the `PRISM_FIREFOX_PATH`
 * environment variable, then standard install locations (on Linux the snap package is
 * skipped, see {@link isSnapFirefox}). Nothing is ever downloaded.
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
  discovery: DiscoveryEnv & { readonly isSnap?: (path: string) => boolean } = {},
): FirefoxDiscovery {
  const env = discovery.env ?? process.env;
  if (executablePath !== undefined && executablePath !== '') {
    return { path: executablePath, source: 'option', searched: [executablePath] };
  }
  const fromEnv = env[FIREFOX_PATH_ENV];
  if (fromEnv !== undefined && fromEnv !== '') {
    return { path: fromEnv, source: 'env', searched: [`$${FIREFOX_PATH_ENV}=${fromEnv}`] };
  }
  const platform = discovery.platform ?? process.platform;
  const isExecutable = discovery.isExecutable ?? defaultIsExecutable;
  const isSnap = discovery.isSnap ?? isSnapFirefox;
  const candidates = firefoxCandidates(platform, env, discovery.home ?? homedir());
  const searched: string[] = [];
  for (const candidate of candidates) {
    if (!isExecutable(candidate)) {
      searched.push(candidate);
      continue;
    }
    if (platform === 'linux' && isSnap(candidate)) {
      searched.push(`${candidate} (snap package, skipped: it cannot use a profile in /tmp)`);
      continue;
    }
    return { path: candidate, source: 'system', searched: [...searched, candidate] };
  }
  return { path: undefined, source: undefined, searched };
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
  /** Extra flags, appended before the initial URL so they can override ours. */
  readonly extraArgs?: readonly string[];
  /** Default: `process.platform`. */
  readonly platform?: NodeJS.Platform;
}

/**
 * Builds Firefox's command line: WebDriver BiDi on a port the system picks (Firefox prints
 * the address on stderr), the temporary profile, and a new instance that never hands the
 * start over to a Firefox the user already runs. On Windows `--wait-for-browser` keeps
 * Firefox's launcher process alive until the browser exits, so the process the driver started
 * is the root of the browser's tree; on macOS a headed run is brought to the foreground.
 *
 * @param options - Profile folder, headless mode and extras.
 * @returns Flags, ending with the initial URL `about:blank`.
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
  const platform = options.platform ?? process.platform;
  const args = [
    '--remote-debugging-port=0',
    '--profile',
    options.profileDir,
    '--no-remote',
    '--new-instance',
  ];
  if (platform === 'win32') args.push('--wait-for-browser');
  if (options.headless) args.push('--headless');
  else if (platform === 'darwin') args.push('--foreground');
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

/** A Firefox preference value, as `user.js` holds it. */
export type FirefoxPref = string | number | boolean;

/**
 * Preferences written to every temporary profile's `user.js`. They make runs repeatable and
 * keep Firefox off the network on its own: no first-run or welcome pages, no default-browser
 * check, no updates of Firefox, add-ons or media plugins (OpenH264, Widevine), no telemetry or health reports (Prism has no telemetry, and neither does
 * the browser it starts), no remote settings, Safe Browsing, captive-portal or connectivity
 * checks, no speculative connections, no translations pop-up. Popups are allowed (like
 * Chromium's `--disable-popup-blocking`) and slow scripts are never stopped with a prompt.
 * Downloads are saved without asking into `downloads/` inside the profile, which is removed at
 * `close()`, so a test never writes into the user's Downloads folder. Firefox's remote agent
 * adds its own recommended preferences on top of these once it starts.
 */
export const FIREFOX_PREFS: Readonly<Record<string, FirefoxPref>> = {
  // WebDriver BiDi only (no CDP).
  'remote.active-protocols': 1,
  'app.update.disabledForTesting': true,
  'app.update.auto': false,
  'app.update.checkInstallTime': false,
  'browser.shell.checkDefaultBrowser': false,
  'browser.startup.page': 0,
  'browser.startup.homepage': 'about:blank',
  'browser.startup.homepage_override.mstone': 'ignore',
  'startup.homepage_welcome_url': 'about:blank',
  'startup.homepage_welcome_url.additional': '',
  'browser.aboutwelcome.enabled': false,
  'browser.newtabpage.enabled': false,
  'browser.tabs.warnOnClose': false,
  'browser.tabs.warnOnCloseOtherTabs': false,
  'browser.warnOnQuit': false,
  'browser.sessionstore.resume_from_crash': false,
  'toolkit.startup.max_resumed_crashes': -1,
  'browser.translations.enable': false,
  'browser.translations.automaticallyPopup': false,
  'datareporting.policy.dataSubmissionEnabled': false,
  'datareporting.healthreport.uploadEnabled': false,
  'toolkit.telemetry.enabled': false,
  'toolkit.telemetry.server': '',
  'toolkit.telemetry.reportingpolicy.firstRun': false,
  'browser.ping-centre.telemetry': false,
  'app.normandy.enabled': false,
  'app.shield.optoutstudies.enabled': false,
  'services.settings.server': 'data:,#remote-settings-dummy/v1',
  'browser.safebrowsing.malware.enabled': false,
  'browser.safebrowsing.phishing.enabled': false,
  'browser.safebrowsing.downloads.enabled': false,
  'browser.safebrowsing.blockedURIs.enabled': false,
  'browser.safebrowsing.provider.mozilla.updateURL': '',
  'browser.search.update': false,
  // Gecko Media Plugins (OpenH264, Widevine): no update checks or downloads.
  'media.gmp-manager.updateEnabled': false,
  'media.gmp-manager.url': '',
  'media.gmp-gmpopenh264.autoupdate': false,
  'media.gmp-gmpopenh264.enabled': false,
  'media.gmp-widevinecdm.autoupdate': false,
  'media.gmp-widevinecdm.enabled': false,
  'app.update.url': '',
  'extensions.update.enabled': false,
  'extensions.getAddons.cache.enabled': false,
  'extensions.blocklist.enabled': false,
  'network.captive-portal-service.enabled': false,
  'network.connectivity-service.enabled': false,
  'network.dns.disablePrefetch': true,
  'network.http.speculative-parallel-limit': 0,
  'network.prefetch-next': false,
  'dom.disable_open_during_load': false,
  'dom.max_script_run_time': 0,
  'dom.max_chrome_script_run_time': 0,
  'browser.download.folderList': 2,
  'browser.download.useDownloadDir': true,
  'browser.download.always_ask_before_handling_new_types': false,
  'browser.download.panel.shown': true,
  'browser.download.start_downloads_in_tmp_dir': false,
};

/**
 * Environment variables every Firefox the driver starts gets (the caller's `env` can override
 * them): no crash reporter, and `MOZ_REMOTE_SETTINGS_DEVTOOLS=1`, without which release builds
 * ignore the `services.settings.server` preference and fetch remote settings from Mozilla at
 * start-up (seen with Firefox 162).
 */
export const FIREFOX_ENV: Readonly<Record<string, string>> = {
  MOZ_CRASHREPORTER_DISABLE: '1',
  MOZ_REMOTE_SETTINGS_DEVTOOLS: '1',
};

/**
 * The text of a `user.js` file: one `user_pref(name, value);` line per preference, values as
 * JSON (strings quoted and escaped, numbers and booleans as they are).
 *
 * @param prefs - The preferences.
 * @returns The file's contents.
 *
 * @example
 * ```ts
 * import { userJs } from './firefox-launcher.js'; // internal module
 *
 * userJs({ 'browser.startup.page': 0, 'browser.startup.homepage': 'about:blank' });
 * // 'user_pref("browser.startup.page", 0);\nuser_pref("browser.startup.homepage", "about:blank");\n'
 * ```
 */
export function userJs(prefs: Readonly<Record<string, FirefoxPref>>): string {
  return Object.entries(prefs)
    .map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});\n`)
    .join('');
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
  /** Preferences added to (and overriding) {@link FIREFOX_PREFS}. */
  readonly prefs?: Readonly<Record<string, FirefoxPref>>;
  /** How long `kill()` waits for the process tree to clear. */
  readonly killWaitMs?: number;
}

/**
 * Starts Firefox with a fresh temporary profile (`prism-firefox-*`, with {@link FIREFOX_PREFS}
 * and the caller's `prefs` in `user.js`) and WebDriver BiDi on a free port, with
 * {@link FIREFOX_ENV} in its environment. Read the BiDi address with
 * {@link waitForBidiAddress}; call `kill()` at the end.
 *
 * @param options - Executable, headless mode and extras.
 * @returns The running process.
 * @throws Error when the executable cannot be started.
 *
 * @example
 * ```ts
 * import { launchFirefoxProcess, waitForBidiAddress } from './firefox-launcher.js'; // internal module
 *
 * const firefox = await launchFirefoxProcess({ executablePath: '/usr/bin/firefox', headless: true });
 * const address = await waitForBidiAddress(firefox, AbortSignal.timeout(30_000));
 * await firefox.kill();
 * ```
 */
export function launchFirefoxProcess(options: FirefoxProcessOptions): Promise<SpawnedBrowser> {
  return startBrowserProcess({
    executablePath: options.executablePath,
    profilePrefix: 'prism-firefox-',
    args: (profileDir) =>
      firefoxArgs({
        profileDir,
        headless: options.headless,
        ...(options.windowSize === undefined ? {} : { windowSize: options.windowSize }),
        ...(options.args === undefined ? {} : { extraArgs: options.args }),
      }),
    prepareProfile: (profileDir) =>
      writeFile(
        join(profileDir, 'user.js'),
        userJs({
          ...FIREFOX_PREFS,
          'browser.download.dir': join(profileDir, 'downloads'),
          ...options.prefs,
        }),
        'utf8',
      ),
    pipe: false,
    env: { ...FIREFOX_ENV, ...options.env },
    ...(options.killWaitMs === undefined ? {} : { killWaitMs: options.killWaitMs }),
  });
}

/**
 * The line Firefox writes to stderr once WebDriver BiDi listens, complete (up to its line
 * break), so an address split across two stderr chunks is not read half-way.
 */
const BIDI_LISTENING = /WebDriver BiDi listening on (ws:\/\/[^\s]+)\r?\n/;
/** The same line at the end of the output, once Firefox has exited (no line break needed). */
const BIDI_LISTENING_AT_END = /WebDriver BiDi listening on (ws:\/\/[^\s]+)\s*$/;

/**
 * Waits for Firefox to print `WebDriver BiDi listening on ws://…` on stderr and returns that
 * address (without a path; append `/session`).
 *
 * @param browser - The process from {@link launchFirefoxProcess}.
 * @param signal - Stops the wait (launch timeout, caller cancellation).
 * @returns The `ws://host:port` address.
 * @throws Error when Firefox exits first (its output is in `browser.stderrTail()`), or with
 *   the signal's reason.
 *
 * @example
 * ```ts
 * const address = await waitForBidiAddress(firefox, AbortSignal.timeout(30_000));
 * // 'ws://127.0.0.1:41235'
 * ```
 */
export function waitForBidiAddress(browser: SpawnedBrowser, signal: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason as Error);
      return;
    }
    let seen = browser.stderrTail();
    let done = false;
    const finish = (fn: () => void): void => {
      if (done) return;
      done = true;
      off();
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    const check = (atEnd = false): void => {
      const match = BIDI_LISTENING.exec(seen) ?? (atEnd ? BIDI_LISTENING_AT_END.exec(seen) : null);
      if (match?.[1] !== undefined) {
        const address = match[1].replace(/\/+$/, '');
        finish(() => resolve(address));
      }
    };
    const off = browser.onStderr((chunk) => {
      // Keep enough to see a line split across chunks.
      seen = (seen + chunk).slice(-8_192);
      check();
    });
    const onAbort = (): void => finish(() => reject(signal.reason as Error));
    signal.addEventListener('abort', onAbort, { once: true });
    void browser.exited.then(() =>
      // Let the last stderr chunk arrive before deciding the line never came.
      browser.stderrDone.then(() => {
        check(true);
        finish(() => reject(new Error('Firefox exited before it opened its WebDriver BiDi port')));
      }),
    );
    check();
  });
}
