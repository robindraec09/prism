import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';

import { DOCTOR_GROUPS, type DoctorGroup } from './args.js';
import { packageInfo } from './package-info.js';

/**
 * Outcome of one `prism doctor` check: `ok`, `warn` (may work, worth a look)
 * or `fail` (this platform cannot work until it is fixed).
 *
 * @example
 * ```ts
 * const status: CheckStatus = 'warn';
 * ```
 */
export type CheckStatus = 'ok' | 'warn' | 'fail';

/**
 * One line of the doctor's report.
 *
 * @example
 * ```ts
 * const result: CheckResult = {
 *   group: 'android', name: 'Devices', status: 'warn',
 *   detail: 'no device or emulator is connected',
 *   fix: 'Start an emulator (emulator -avd <name>) or connect a device with USB debugging on.',
 * };
 * ```
 */
export interface CheckResult {
  readonly group: DoctorGroup;
  readonly name: string;
  readonly status: CheckStatus;
  /** What was found. */
  readonly detail: string;
  /** How to fix it; set unless `ok`. */
  readonly fix?: string;
}

/** What a local command printed. `error` is set when it could not run at all (`ENOENT`, timeout). */
export interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

/**
 * Everything the checks read from the machine, so tests can inject fakes.
 * {@link systemDoctorEnv} is the real one.
 *
 * @example
 * ```ts
 * const env: DoctorEnv = { ...(await systemDoctorEnv()), platform: 'linux', env: {} };
 * ```
 */
export interface DoctorEnv {
  readonly platform: NodeJS.Platform;
  /** Environment variables. Only `ANDROID_HOME`, `ANDROID_SDK_ROOT` and `JAVA_HOME` values are ever printed. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly nodeVersion: string;
  /** prismtest's `engines.node`, for example `>=22.12.0`. */
  readonly nodeRange: string;
  /** Runs a local program (no shell) with a time limit. Never rejects. */
  run(command: string, args: readonly string[]): Promise<CommandResult>;
  isDirectory(path: string): boolean;
  isExecutable(path: string): boolean;
  /** `findChromium` of `@prismtest/web`. */
  findChromium(): { readonly path?: string; readonly source?: string };
  /** `findChromium({ channel: 'msedge' })` of `@prismtest/web`: stable Microsoft Edge. */
  findEdge(): { readonly path?: string };
  /**
   * `androidSdkRoot` of `@prismtest/android`: the SDK from `ANDROID_HOME`, else
   * `ANDROID_SDK_ROOT` (empty counts as unset). The same helper picks the adb
   * that {@link DoctorEnv.adbPath} returns, so the two checks always agree.
   */
  androidSdk(): { readonly variable: string; readonly path: string } | undefined;
  /** `resolveAdbPath` of `@prismtest/android`. */
  adbPath(): string;
  /** `parseDevices` of `@prismtest/android`. */
  parseDevices(output: string): readonly {
    readonly serial: string;
    readonly state: string;
    readonly props: Readonly<Record<string, string>>;
  }[];
}

/** Time limit of each local command. */
export const DOCTOR_COMMAND_TIMEOUT_MS = 10_000;

function runCommand(command: string, args: readonly string[]): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: DOCTOR_COMMAND_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const e = error as { code?: unknown; killed?: boolean; message: string };
        if (typeof e.code === 'number') {
          resolve({ code: e.code, stdout, stderr });
          return;
        }
        resolve({
          code: null,
          stdout,
          stderr,
          error:
            e.code === 'ENOENT'
              ? 'not found'
              : e.killed === true
                ? `no answer within ${DOCTOR_COMMAND_TIMEOUT_MS / 1000}s`
                : String(e.code ?? e.message),
        });
      },
    );
  });
}

/**
 * The real machine: `process` values, the file system, `execFile` with a
 * 10 s limit, and discovery from `@prismtest/web` and `@prismtest/android`
 * (imported here, so `prism test` never loads the drivers).
 *
 * @example
 * ```ts
 * const results = await runChecks(await systemDoctorEnv());
 * ```
 */
export async function systemDoctorEnv(): Promise<DoctorEnv> {
  const [web, android] = await Promise.all([
    import('@prismtest/web'),
    import('@prismtest/android'),
  ]);
  return {
    platform: process.platform,
    env: process.env,
    nodeVersion: process.versions.node,
    nodeRange: packageInfo().nodeRange,
    run: runCommand,
    isDirectory: (path) => {
      try {
        return statSync(path).isDirectory();
      } catch {
        return false;
      }
    },
    isExecutable: (path) => {
      try {
        if (!statSync(path).isFile()) return false;
        accessSync(path, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
    findChromium: () => web.findChromium(),
    findEdge: () => web.findChromium({ channel: 'msedge' }),
    androidSdk: () => android.androidSdkRoot(process.env),
    adbPath: () => android.resolveAdbPath(process.env),
    parseDevices: (output) => android.parseDevices(output),
  };
}

/** Compares dotted versions: negative when `a < b`. */
function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Node.js against prismtest's `engines` (`>=x.y.z`). Required.
 *
 * @example
 * ```ts
 * checkNode({ ...env, nodeVersion: '20.11.0', nodeRange: '>=22.12.0' }).status; // 'fail'
 * ```
 */
export function checkNode(env: Pick<DoctorEnv, 'nodeVersion' | 'nodeRange'>): CheckResult {
  const base = { group: 'node', name: 'Node.js' } as const;
  const minimum = /^\s*>=\s*v?(\d+(?:\.\d+){0,2})\s*$/.exec(env.nodeRange)?.[1];
  if (minimum === undefined) {
    return { ...base, status: 'ok', detail: `${env.nodeVersion} (engines: ${env.nodeRange})` };
  }
  if (compareVersions(env.nodeVersion, minimum) >= 0) {
    return {
      ...base,
      status: 'ok',
      detail: `${env.nodeVersion} (prismtest needs ${env.nodeRange})`,
    };
  }
  return {
    ...base,
    status: 'fail',
    detail: `${env.nodeVersion} is too old: prismtest needs ${env.nodeRange}`,
    fix: `Install Node.js ${minimum} or newer (the current LTS is best), for example with "nvm install --lts" or from https://nodejs.org.`,
  };
}

/**
 * A Chromium-family browser for web tests (`findChromium`; nothing is
 * downloaded). The value of `PRISM_CHROMIUM_PATH` is not printed.
 *
 * @example
 * ```ts
 * checkChromium(env); // { status: 'ok', detail: '/usr/bin/google-chrome', … }
 * ```
 */
export function checkChromium(env: DoctorEnv): CheckResult {
  const base = { group: 'web', name: 'Chrome/Chromium' } as const;
  const found = env.findChromium();
  if (found.source === 'env' || found.source === 'option') {
    return found.path !== undefined && env.isExecutable(found.path)
      ? { ...base, status: 'ok', detail: 'the browser PRISM_CHROMIUM_PATH points to' }
      : {
          ...base,
          status: 'fail',
          detail: 'PRISM_CHROMIUM_PATH is set, but it is not an executable file',
          fix: 'Set PRISM_CHROMIUM_PATH to the browser binary itself (on macOS inside the .app, for example …/Google Chrome.app/Contents/MacOS/Google Chrome), or unset it to search the standard locations.',
        };
  }
  if (found.path !== undefined) return { ...base, status: 'ok', detail: found.path };
  return {
    ...base,
    status: 'fail',
    detail: 'no Chrome, Chromium or Edge found in the standard install locations',
    fix: 'Install Google Chrome or Chromium, or set PRISM_CHROMIUM_PATH to a browser binary. Prism never downloads a browser.',
  };
}

/**
 * Stable Microsoft Edge, which web tests launch with `channel: 'msedge'` (P1-14). Only those
 * need it, so a missing Edge is a warning, never a failure.
 *
 * @example
 * ```ts
 * checkEdge(env); // { status: 'ok', detail: '/usr/bin/microsoft-edge-stable', … }
 * ```
 */
export function checkEdge(env: DoctorEnv): CheckResult {
  const base = { group: 'web', name: 'Microsoft Edge' } as const;
  const found = env.findEdge();
  if (found.path !== undefined) return { ...base, status: 'ok', detail: found.path };
  return {
    ...base,
    status: 'warn',
    detail: "no stable Edge found; only tests with channel: 'msedge' need it",
    fix: "Install Microsoft Edge (stable) to run tests with channel: 'msedge'. Other web tests do not need it.",
  };
}

function pathFor(platform: NodeJS.Platform) {
  return platform === 'win32' ? win32 : posix;
}

/** `1.8.0_292` → 8, `17.0.2` → 17, `21` → 21. */
function javaMajor(version: string): number {
  const [first = '0', second = '0'] = version.split(/[._+-]/);
  return first === '1' ? Number(second) : Number(first);
}

/**
 * Java for the Android SDK tools (`sdkmanager`, `avdmanager`), which need 17
 * or newer: `$JAVA_HOME/bin/java` when `JAVA_HOME` is set, else `java` on
 * `PATH`. Missing Java is a warning, or a failure when the android group is
 * required (`--require android`).
 *
 * @example
 * ```ts
 * await checkJava(env); // { status: 'ok', detail: 'Java 17.0.2 (JAVA_HOME=/opt/jdk-17)', … }
 * ```
 */
export async function checkJava(env: DoctorEnv, required = false): Promise<CheckResult> {
  const base = { group: 'android', name: 'Java' } as const;
  const home = env.env['JAVA_HOME'];
  const path = pathFor(env.platform);
  let java = 'java';
  if (home !== undefined && home !== '') {
    java = path.join(home, 'bin', env.platform === 'win32' ? 'java.exe' : 'java');
    if (!env.isExecutable(java)) {
      return {
        ...base,
        status: 'fail',
        detail: `JAVA_HOME is ${home}, but it has no bin/${path.basename(java)}`,
        fix: 'Point JAVA_HOME at a JDK 17 or newer (the directory that contains bin/), or unset it to use java from PATH.',
      };
    }
  }
  const where = java === 'java' ? 'on PATH' : `JAVA_HOME=${home ?? ''}`;
  const result = await env.run(java, ['-version']);
  const version = /version "([^"]+)"/.exec(`${result.stderr}\n${result.stdout}`)?.[1];
  if (result.error !== undefined || version === undefined) {
    return {
      ...base,
      status: required ? 'fail' : 'warn',
      detail:
        result.error === 'not found'
          ? 'java not found on PATH and JAVA_HOME is not set'
          : `java -version did not report a version (${result.error ?? `exit code ${String(result.code)}`})`,
      fix: 'Install a JDK 17 or newer (for example Eclipse Temurin) and set JAVA_HOME. The Android SDK tools need it to create and manage emulators.',
    };
  }
  if (javaMajor(version) < 17) {
    return {
      ...base,
      status: 'warn',
      detail: `Java ${version} (${where}) is older than 17`,
      fix: 'Install a JDK 17 or newer and point JAVA_HOME at it; current Android SDK tools do not run on older Java.',
    };
  }
  return { ...base, status: 'ok', detail: `Java ${version} (${where})` };
}

/**
 * The Android SDK directory from `ANDROID_HOME` (or `ANDROID_SDK_ROOT`).
 *
 * @example
 * ```ts
 * checkAndroidSdk(env); // { status: 'ok', detail: 'ANDROID_HOME=/opt/android-sdk', … }
 * ```
 */
export function checkAndroidSdk(env: DoctorEnv): CheckResult {
  const base = { group: 'android', name: 'Android SDK' } as const;
  const found = env.androidSdk();
  if (found === undefined) {
    return {
      ...base,
      status: 'warn',
      detail: 'ANDROID_HOME is not set',
      fix: 'Install the Android SDK (with Android Studio or the command-line tools) and set ANDROID_HOME to its directory. Without it Prism uses adb from PATH and cannot manage emulators.',
    };
  }
  const { variable: name, path: sdk } = found;
  if (!env.isDirectory(sdk)) {
    return {
      ...base,
      status: 'fail',
      detail: `${name} is ${sdk}, but that directory does not exist`,
      fix: `Set ${name} to the Android SDK directory (it contains platform-tools/), or unset it.`,
    };
  }
  return { ...base, status: 'ok', detail: `${name}=${sdk}` };
}

/**
 * Runs `adb version` with the adb Prism would use.
 *
 * @example
 * ```ts
 * await checkAdb(env); // { status: 'ok', detail: 'Android Debug Bridge version 1.0.41 (adb on PATH)', … }
 * ```
 */
export async function checkAdb(env: DoctorEnv): Promise<CheckResult> {
  const base = { group: 'android', name: 'adb' } as const;
  const adb = env.adbPath();
  const fromSdk = adb !== 'adb' && adb !== 'adb.exe';
  // The path is built from ANDROID_HOME/ANDROID_SDK_ROOT, which may be printed.
  const where = fromSdk ? adb : 'adb on PATH';
  const result = await env.run(adb, ['version']);
  if (result.error !== undefined || result.code !== 0) {
    return {
      ...base,
      status: 'fail',
      detail: `${where} could not run (${result.error ?? `exit code ${String(result.code)}`})`,
      fix: fromSdk
        ? 'Install the platform-tools package: sdkmanager "platform-tools" (or in Android Studio: SDK Manager > SDK Tools).'
        : 'Install the Android SDK platform-tools and set ANDROID_HOME, or put adb on PATH.',
    };
  }
  const first = result.stdout.split(/\r?\n/)[0]?.trim() ?? '';
  return { ...base, status: 'ok', detail: `${first === '' ? 'adb' : first} (${where})` };
}

/**
 * Lists Android devices and emulators with `adb devices -l`.
 *
 * @example
 * ```ts
 * await checkDevices(env); // { status: 'ok', detail: '1 ready: emulator-5554 (sdk_gphone64_x86_64)', … }
 * ```
 */
export async function checkDevices(env: DoctorEnv, adbWorks: boolean): Promise<CheckResult> {
  const base = { group: 'android', name: 'Devices' } as const;
  if (!adbWorks) {
    return {
      ...base,
      status: 'warn',
      detail: 'not checked, because adb cannot run',
      fix: 'Fix adb first (see above).',
    };
  }
  const result = await env.run(env.adbPath(), ['devices', '-l']);
  if (result.error !== undefined || result.code !== 0) {
    return {
      ...base,
      status: 'warn',
      detail: `adb devices failed (${result.error ?? `exit code ${String(result.code)}`})`,
      fix: 'Restart the adb server with "adb kill-server" and run prism doctor again.',
    };
  }
  const devices = env.parseDevices(result.stdout);
  const ready = devices.filter((d) => d.state === 'device');
  const label = (d: (typeof devices)[number]) =>
    d.props['model'] === undefined ? d.serial : `${d.serial} (${d.props['model']})`;
  const others = devices.filter((d) => d.state !== 'device');
  const otherText = others.map((d) => `${label(d)} is ${d.state}`).join(', ');
  if (ready.length > 0) {
    return {
      ...base,
      status: 'ok',
      detail: `${ready.length} ready: ${ready.map(label).join(', ')}${otherText === '' ? '' : `; ${otherText}`}`,
    };
  }
  if (others.length > 0) {
    const unauthorized = others.some((d) => d.state === 'unauthorized');
    return {
      ...base,
      status: 'warn',
      detail: otherText,
      fix: unauthorized
        ? 'Unlock the device and accept the "Allow USB debugging" prompt; if it does not appear, run "adb kill-server" and reconnect.'
        : 'Reconnect the device or restart the emulator, then run prism doctor again.',
    };
  }
  return {
    ...base,
    status: 'warn',
    detail: 'no device or emulator is connected',
    fix: 'Start an emulator (emulator -avd <name>, or from Android Studio) or connect a device with USB debugging on.',
  };
}

/**
 * Xcode for iOS testing (macOS only): `xcodebuild -version`, and which
 * developer directory `xcode-select` points to.
 *
 * @example
 * ```ts
 * await checkXcode(env); // { status: 'ok', detail: 'Xcode 16.1 (/Applications/Xcode.app/Contents/Developer)', … }
 * ```
 */
export async function checkXcode(env: DoctorEnv): Promise<CheckResult> {
  const base = { group: 'ios', name: 'Xcode' } as const;
  const selected = await env.run('xcode-select', ['-p']);
  const dir = selected.code === 0 ? selected.stdout.trim() : '';
  const result = await env.run('xcodebuild', ['-version']);
  const version = /Xcode\s+([\d.]+)/.exec(result.stdout)?.[1];
  if (result.code === 0 && version !== undefined) {
    return { ...base, status: 'ok', detail: `Xcode ${version}${dir === '' ? '' : ` (${dir})`}` };
  }
  if (dir.includes('CommandLineTools')) {
    return {
      ...base,
      status: 'fail',
      detail: `only the Command Line Tools are selected (${dir})`,
      fix: 'Install Xcode from the App Store, then run: sudo xcode-select -s /Applications/Xcode.app/Contents/Developer',
    };
  }
  return {
    ...base,
    status: 'fail',
    detail: `Xcode not found (${result.error ?? `xcodebuild exit code ${String(result.code)}`})`,
    fix: 'Install Xcode from the App Store, open it once to finish installing its components, then run: sudo xcode-select -s /Applications/Xcode.app/Contents/Developer',
  };
}

/**
 * Runs every check for this platform. iOS checks run on macOS only; when the
 * ios group is required elsewhere, it gets one `fail` ("iOS testing needs
 * macOS"), so `prism doctor --require ios` cannot pass on Linux or Windows.
 * A required android group turns missing Java into a failure.
 *
 * @example
 * ```ts
 * const results = await runChecks(await systemDoctorEnv(), { require: ['android'] });
 * results.filter((r) => r.status !== 'ok');
 * ```
 */
export async function runChecks(
  env: DoctorEnv,
  options: { readonly require?: readonly DoctorGroup[] } = {},
): Promise<CheckResult[]> {
  const required = new Set(options.require ?? []);
  const android = (async () => {
    const [java, adb] = await Promise.all([checkJava(env, required.has('android')), checkAdb(env)]);
    const devices = await checkDevices(env, adb.status === 'ok');
    return [java, checkAndroidSdk(env), adb, devices];
  })();
  const ios: Promise<CheckResult[]> =
    env.platform === 'darwin'
      ? checkXcode(env).then((r) => [r])
      : Promise.resolve(
          required.has('ios')
            ? [
                {
                  group: 'ios',
                  name: 'macOS',
                  status: 'fail',
                  detail: `iOS testing needs macOS, but this machine runs ${env.platform}`,
                  fix: 'Run iOS tests on a Mac (or a macOS CI runner), or drop --require ios here.',
                },
              ]
            : [],
        );
  return [checkNode(env), checkChromium(env), checkEdge(env), ...(await android), ...(await ios)];
}

const GROUP_TITLES: Readonly<Record<DoctorGroup, string>> = {
  node: 'Node.js',
  web: 'Web',
  android: 'Android',
  ios: 'iOS',
};

/**
 * Formats the report and decides the exit code: 1 when a check of a
 * required group (`node`, plus `require`) failed, else 0.
 *
 * @example
 * ```ts
 * const { text, exitCode } = formatDoctorReport(results, { require: ['android'], platform: 'linux' });
 * ```
 */
export function formatDoctorReport(
  results: readonly CheckResult[],
  options: { readonly require: readonly DoctorGroup[]; readonly platform: NodeJS.Platform },
): { text: string; exitCode: number } {
  const required = new Set<DoctorGroup>(['node', ...options.require]);
  const width = Math.max(...results.map((r) => r.name.length));
  const lines: string[] = [];
  for (const group of DOCTOR_GROUPS) {
    const inGroup = results.filter((r) => r.group === group);
    const suffix = group !== 'node' && required.has(group) ? ' (required)' : '';
    lines.push(`${GROUP_TITLES[group]}${suffix}`);
    if (inGroup.length === 0 && group === 'ios') {
      lines.push(`  iOS testing needs macOS; not checked on ${options.platform}.`);
    }
    for (const r of inGroup) {
      lines.push(`  ${r.status.padEnd(4)}  ${r.name.padEnd(width)}  ${r.detail}`);
      if (r.fix !== undefined && r.status !== 'ok') {
        lines.push(`  ${''.padEnd(4)}  ${''.padEnd(width)}  fix: ${r.fix}`);
      }
    }
    lines.push('');
  }
  const count = (s: CheckStatus) => results.filter((r) => r.status === s).length;
  const fatal = results.filter((r) => r.status === 'fail' && required.has(r.group));
  const optional = [
    ...new Set(
      results.filter((r) => r.status === 'fail' && !required.has(r.group)).map((r) => r.group),
    ),
  ];
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  let summary = `${count('ok')} ok, ${plural(count('warn'), 'warning')}, ${plural(count('fail'), 'failure')}.`;
  if (fatal.length > 0) {
    summary += ` Required checks failed: ${fatal.map((r) => r.name).join(', ')}.`;
  }
  if (optional.length > 0) {
    summary += ` Failures in ${optional.join(', ')} only matter if you test there; pass ${optional
      .map((g) => `--require ${g}`)
      .join(' ')} to make them fail this command.`;
  }
  lines.push(summary);
  return { text: `${lines.join('\n')}\n`, exitCode: fatal.length > 0 ? 1 : 0 };
}
