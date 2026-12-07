import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

import type { DoctorArea } from './args.js';

/**
 * Result of one doctor check. `fail` makes `prism doctor` exit with code 1;
 * `warn`, `info` and `skip` do not, unless the check's area is required
 * (`--require`), which turns anything but `ok` into `fail`.
 *
 * @example
 * ```ts
 * import type { CheckStatus } from 'prismtest';
 *
 * const status: CheckStatus = 'warn';
 * ```
 */
export type CheckStatus = 'ok' | 'warn' | 'fail' | 'info' | 'skip';

/**
 * One row of the doctor report.
 *
 * @example
 * ```ts
 * import type { DoctorCheck } from 'prismtest';
 *
 * const row: DoctorCheck = {
 *   id: 'adb', area: 'android', title: 'adb', status: 'warn',
 *   detail: 'adb was not found on PATH.',
 *   fix: 'Install Android SDK Platform-Tools and set ANDROID_HOME.',
 * };
 * ```
 */
export interface DoctorCheck {
  /** Stable identifier for scripts: `node`, `typescript`, `chromium`, `android-sdk`, `adb`, `android-devices`, `java`, `xcode`, `package-manager`. */
  readonly id: string;
  /** `node` and `tools` rows are never required; see {@link DoctorArea} for the others. */
  readonly area: DoctorArea | 'node' | 'tools';
  readonly title: string;
  readonly status: CheckStatus;
  /** What was found, or what was looked for. */
  readonly detail: string;
  /** What to do; present when the status is not `ok`. */
  readonly fix?: string;
}

/**
 * The result of {@link runDoctor}.
 *
 * @example
 * ```ts
 * import { runDoctor } from 'prismtest';
 *
 * const report = await runDoctor({ require: ['web'] });
 * process.exitCode = report.ok ? 0 : 1;
 * ```
 */
export interface DoctorReport {
  /** `false` when any check failed. */
  readonly ok: boolean;
  readonly platform: string;
  readonly arch: string;
  readonly nodeVersion: string;
  readonly required: readonly DoctorArea[];
  readonly checks: readonly DoctorCheck[];
}

/**
 * Output of a command the doctor ran.
 *
 * @example
 * ```ts
 * import type { CommandResult } from 'prismtest';
 *
 * const missing: CommandResult = { status: null, stdout: '', stderr: '', error: 'ENOENT' };
 * ```
 */
export interface CommandResult {
  /** Exit code; `null` when the command could not start or was killed. */
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Error code when the command could not run, for example `ENOENT` or `ETIMEDOUT`. */
  readonly error?: string;
}

/**
 * Everything the doctor looks at. Each defaults to the real machine; tests
 * replace them to fake one.
 *
 * @example
 * ```ts
 * import { runDoctor } from 'prismtest';
 *
 * const report = await runDoctor({
 *   platform: 'linux',
 *   env: { PATH: '/usr/bin' },
 *   nodeVersion: '22.12.0',
 *   run: () => ({ status: null, stdout: '', stderr: '', error: 'ENOENT' }),
 * });
 * ```
 */
export interface DoctorProbes {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Without the leading `v`. */
  readonly nodeVersion?: string;
  /** The `engines.node` range to check. Default: the one in `prismtest`'s package.json. */
  readonly engines?: string;
  /** Whether Node.js strips TypeScript types (can load `prism.config.ts`). */
  readonly typeStripping?: boolean;
  readonly home?: string;
  readonly exists?: (path: string) => boolean;
  readonly isExecutable?: (path: string) => boolean;
  /** Runs a local command with a time limit. Never anything that uses the network. */
  readonly run?: (command: string, args: readonly string[]) => CommandResult;
}

/**
 * Options of {@link runDoctor}.
 *
 * @example
 * ```ts
 * import type { DoctorOptions } from 'prismtest';
 *
 * const options: DoctorOptions = { require: ['android'] };
 * ```
 */
export interface DoctorOptions extends DoctorProbes {
  /** Areas whose checks must all be `ok`. */
  readonly require?: readonly DoctorArea[];
}

/** Time limit of each command the doctor runs. */
export const DOCTOR_COMMAND_TIMEOUT_MS = 10_000;

/**
 * Checks this machine for what Prism needs (EMU-5, cli.md §5): Node.js
 * against `engines`, TypeScript config support, Chromium (honouring
 * `PRISM_CHROMIUM_PATH`), the Android SDK, adb and connected devices, Java,
 * Xcode on macOS, and npm/pnpm. Makes no network calls and sends nothing
 * anywhere.
 *
 * @param options - Required areas, and probes to fake a machine in tests.
 * @returns One row per check, and whether any failed.
 *
 * @example
 * ```ts
 * import { formatDoctorReport, runDoctor } from 'prismtest';
 *
 * const report = await runDoctor();
 * console.log(formatDoctorReport(report));
 * ```
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const exists = options.exists ?? existsSync;
  const isExecutable = options.isExecutable ?? defaultIsExecutable;
  const run = options.run ?? ((command, args) => defaultRun(command, args, platform));
  const required = [...new Set(options.require ?? [])];
  const path = platform === 'win32' ? win32 : posix;
  const exe = (name: string) => (platform === 'win32' ? `${name}.exe` : name);
  const nonEmpty = (name: string): string | undefined => {
    const value = env[name];
    return value === undefined || value === '' ? undefined : value;
  };
  /** Status for something missing: `fail` in a required area, else `otherwise`. */
  const missing = (area: DoctorCheck['area'], otherwise: CheckStatus): CheckStatus =>
    area !== 'node' && area !== 'tools' && required.includes(area) ? 'fail' : otherwise;
  const firstLine = (r: CommandResult) =>
    `${r.stdout}\n${r.stderr}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l !== '') ?? '';
  const ran = (r: CommandResult) => r.error === undefined && r.status === 0;
  const checks: DoctorCheck[] = [];

  // Node.js against engines.
  const engines = options.engines ?? ownEngines();
  const satisfied = engines === undefined ? undefined : satisfiesRange(nodeVersion, engines);
  checks.push(
    satisfied === false
      ? {
          id: 'node',
          area: 'node',
          title: 'Node.js',
          status: 'fail',
          detail: `v${nodeVersion} does not satisfy ${engines}.`,
          fix: `Install a Node.js version that matches ${engines} (the current LTS is a good choice), for example with nvm, fnm or from nodejs.org.`,
        }
      : {
          id: 'node',
          area: 'node',
          title: 'Node.js',
          status: satisfied === true ? 'ok' : 'info',
          detail:
            satisfied === true
              ? `v${nodeVersion} (needs ${engines})`
              : `v${nodeVersion}; could not check it against "${engines ?? 'unknown'}".`,
        },
  );

  // TypeScript config files.
  const typeStripping = options.typeStripping ?? hasTypeStripping();
  checks.push(
    typeStripping
      ? {
          id: 'typescript',
          area: 'node',
          title: 'TypeScript config',
          status: 'ok',
          detail: 'Node.js strips TypeScript types, so prism.config.ts loads.',
        }
      : {
          id: 'typescript',
          area: 'node',
          title: 'TypeScript config',
          status: 'warn',
          detail: `Node.js v${nodeVersion} does not strip TypeScript types by default, so prism.config.ts does not load (test files do; the runner enables it for workers).`,
          fix: 'Use Node.js 22.18 or later, set NODE_OPTIONS=--experimental-strip-types, or use prism.config.mjs.',
        },
  );

  // Chromium.
  const { CHROMIUM_PATH_ENV, findChromium } = await import('@prismtest/web');
  const chromium = findChromium(undefined, {
    env: env as NodeJS.ProcessEnv,
    platform,
    home: options.home ?? homedir(),
    isExecutable,
  });
  if (chromium.path !== undefined && chromium.source === 'env' && !isExecutable(chromium.path)) {
    checks.push({
      id: 'chromium',
      area: 'web',
      title: 'Chromium',
      status: missing('web', 'warn'),
      detail: `${CHROMIUM_PATH_ENV} is set to ${chromium.path}, which is not an executable file.`,
      fix: `Point ${CHROMIUM_PATH_ENV} at a Chrome, Chromium or Edge executable, or unset it to use an installed browser.`,
    });
  } else if (chromium.path !== undefined) {
    checks.push({
      id: 'chromium',
      area: 'web',
      title: 'Chromium',
      status: 'ok',
      detail: `${chromium.path}${chromium.source === 'env' ? ` (from ${CHROMIUM_PATH_ENV})` : ''}`,
    });
  } else {
    checks.push({
      id: 'chromium',
      area: 'web',
      title: 'Chromium',
      status: missing('web', 'warn'),
      detail: `No Chrome, Chromium or Edge found (looked in ${chromium.searched.length} places).`,
      fix: `Install Google Chrome or Chromium, or set ${CHROMIUM_PATH_ENV} to a browser executable. Prism never downloads one.`,
    });
  }

  // Android SDK, adb, devices, Java.
  const sdkVar = nonEmpty('ANDROID_HOME') !== undefined ? 'ANDROID_HOME' : 'ANDROID_SDK_ROOT';
  const sdk = nonEmpty(sdkVar);
  const sdkFix =
    'Install Android Studio or the Android command-line tools, then set ANDROID_HOME to the SDK directory ' +
    '(usually ~/Android/Sdk on Linux, ~/Library/Android/sdk on macOS, %LOCALAPPDATA%\\Android\\Sdk on Windows).';
  if (sdk === undefined) {
    checks.push({
      id: 'android-sdk',
      area: 'android',
      title: 'Android SDK',
      status: missing('android', 'warn'),
      detail: 'Neither ANDROID_HOME nor ANDROID_SDK_ROOT is set.',
      fix: sdkFix,
    });
  } else if (!exists(sdk)) {
    checks.push({
      id: 'android-sdk',
      area: 'android',
      title: 'Android SDK',
      status: missing('android', 'warn'),
      detail: `${sdkVar} is set to ${sdk}, which does not exist.`,
      fix: sdkFix,
    });
  } else {
    checks.push({
      id: 'android-sdk',
      area: 'android',
      title: 'Android SDK',
      status: 'ok',
      detail: `${sdk} (${sdkVar})`,
    });
  }

  // The same rule as resolveAdbPath in @prismtest/android.
  const adb = sdk === undefined ? exe('adb') : path.join(sdk, 'platform-tools', exe('adb'));
  const adbVersion = run(adb, ['version']);
  const adbOk = ran(adbVersion);
  checks.push(
    adbOk
      ? { id: 'adb', area: 'android', title: 'adb', status: 'ok', detail: `${firstLine(adbVersion)} (${adb})` }
      : {
          id: 'adb',
          area: 'android',
          title: 'adb',
          status: missing('android', 'warn'),
          detail:
            sdk === undefined
              ? `adb was not found on PATH${describeFailure(adbVersion)}.`
              : `${adb} could not be run${describeFailure(adbVersion)}.`,
          fix: 'Install Android SDK Platform-Tools (sdkmanager "platform-tools", or SDK Manager in Android Studio).',
        },
  );

  if (!adbOk) {
    checks.push({
      id: 'android-devices',
      area: 'android',
      title: 'Android devices',
      status: missing('android', 'skip'),
      detail: 'Not checked: adb is not available.',
      fix: 'Fix adb first.',
    });
  } else {
    const { parseDevices } = await import('@prismtest/android');
    const listed = run(adb, ['devices']);
    const devices = ran(listed) ? parseDevices(listed.stdout) : [];
    const ready = devices.filter((d) => d.state === 'device');
    const all = devices.map((d) => `${d.serial} (${d.state})`).join(', ');
    checks.push(
      !ran(listed)
        ? {
            id: 'android-devices',
            area: 'android',
            title: 'Android devices',
            status: missing('android', 'warn'),
            detail: `adb devices failed${describeFailure(listed)}.`,
            fix: 'Run "adb kill-server" and try again.',
          }
        : ready.length > 0
          ? { id: 'android-devices', area: 'android', title: 'Android devices', status: 'ok', detail: all }
          : {
              id: 'android-devices',
              area: 'android',
              title: 'Android devices',
              status: missing('android', 'warn'),
              detail: devices.length === 0 ? 'No device or emulator is connected.' : `None ready: ${all}.`,
              fix: 'Start an emulator (emulator -avd <name>) or connect a device with USB debugging on, and accept the debugging prompt on an "unauthorized" device.',
            },
    );
  }

  const javaHome = nonEmpty('JAVA_HOME');
  const java = javaHome === undefined ? exe('java') : path.join(javaHome, 'bin', exe('java'));
  const javaVersion = run(java, ['-version']);
  checks.push(
    ran(javaVersion)
      ? { id: 'java', area: 'android', title: 'Java', status: 'ok', detail: `${firstLine(javaVersion)} (${java})` }
      : {
          id: 'java',
          area: 'android',
          title: 'Java',
          status: missing('android', 'warn'),
          detail: `${javaHome === undefined ? 'java was not found on PATH' : `${java} could not be run`}${describeFailure(javaVersion)}. sdkmanager and avdmanager need it to install system images and create emulators.`,
          fix: 'Install a JDK 17 or later (for example Temurin) and set JAVA_HOME.',
        },
  );

  // Xcode.
  if (platform !== 'darwin') {
    checks.push({
      id: 'xcode',
      area: 'ios',
      title: 'Xcode',
      status: missing('ios', 'skip'),
      detail: `iOS testing needs macOS with Xcode; this machine runs ${platform}.`,
      ...(required.includes('ios') ? { fix: 'Run iOS tests on a Mac.' } : {}),
    });
  } else {
    const selected = run('xcode-select', ['-p']);
    const build = run('xcodebuild', ['-version']);
    const developerDir = selected.stdout.trim();
    checks.push(
      ran(selected) && ran(build)
        ? {
            id: 'xcode',
            area: 'ios',
            title: 'Xcode',
            status: 'ok',
            detail: `${firstLine(build)} at ${developerDir} (iOS support is in development)`,
          }
        : {
            id: 'xcode',
            area: 'ios',
            title: 'Xcode',
            status: missing('ios', 'info'),
            detail: ran(selected)
              ? `xcodebuild is not usable with ${developerDir} (only the Command Line Tools may be selected).`
              : 'Xcode was not found.',
            fix: 'Install Xcode from the App Store, then run: sudo xcode-select -s /Applications/Xcode.app',
          },
    );
  }

  // Package manager.
  const userAgent = nonEmpty('npm_config_user_agent');
  const runningUnder = userAgent?.split(' ')[0]?.split('/')[0];
  const found = (['pnpm', 'npm'] as const).flatMap((name) => {
    const r = run(name, ['--version']);
    return ran(r) ? [`${name} ${firstLine(r)}`] : [];
  });
  checks.push(
    found.length > 0
      ? {
          id: 'package-manager',
          area: 'tools',
          title: 'Package manager',
          status: 'ok',
          detail: `${found.join(', ')}${runningUnder === undefined ? '' : ` (running under ${runningUnder})`}`,
        }
      : {
          id: 'package-manager',
          area: 'tools',
          title: 'Package manager',
          status: 'warn',
          detail: 'Neither pnpm nor npm could be run.',
          fix: 'npm comes with Node.js; check that its directory is on PATH. For pnpm, run: corepack enable',
        },
  );

  return {
    ok: !checks.some((c) => c.status === 'fail'),
    platform,
    arch: options.arch ?? process.arch,
    nodeVersion,
    required,
    checks,
  };
}

/**
 * Renders a doctor report as a plain-text table with a fix under each row
 * that needs one, and a one-line summary.
 *
 * @param report - From {@link runDoctor}.
 * @returns Text ending with a newline.
 *
 * @example
 * ```ts
 * import { formatDoctorReport, runDoctor } from 'prismtest';
 *
 * process.stdout.write(formatDoctorReport(await runDoctor()));
 * // Status  Check            Details
 * // ok      Node.js          v22.12.0 (needs >=22.12.0)
 * // warn    Chromium         No Chrome, Chromium or Edge found (looked in 9 places).
 * //         Fix: Install Google Chrome or Chromium, or set PRISM_CHROMIUM_PATH …
 * ```
 */
export function formatDoctorReport(report: DoctorReport): string {
  const statusWidth = Math.max('Status'.length, ...report.checks.map((c) => c.status.length));
  const titleWidth = Math.max('Check'.length, ...report.checks.map((c) => c.title.length));
  const row = (status: string, title: string, detail: string) =>
    `${status.padEnd(statusWidth)}  ${title.padEnd(titleWidth)}  ${detail}`.trimEnd();
  const pad = ' '.repeat(statusWidth + 2 + titleWidth + 2);
  const lines = [
    `Prism doctor (${report.platform} ${report.arch}, Node.js v${report.nodeVersion})`,
    ...(report.required.length > 0 ? [`Required: ${report.required.join(', ')}`] : []),
    '',
    row('Status', 'Check', 'Details'),
  ];
  for (const check of report.checks) {
    lines.push(row(check.status, check.title, check.detail));
    if (check.fix !== undefined && check.status !== 'ok') lines.push(`${pad}Fix: ${check.fix}`);
  }
  const count = (status: CheckStatus) => report.checks.filter((c) => c.status === status).length;
  const failures = count('fail');
  const warnings = count('warn');
  lines.push(
    '',
    failures > 0
      ? `${failures} check${failures === 1 ? '' : 's'} failed${warnings > 0 ? `, ${warnings} warning${warnings === 1 ? '' : 's'}` : ''}.`
      : warnings > 0
        ? `No failures, ${warnings} warning${warnings === 1 ? '' : 's'}. Use --require web,android,ios to make an area mandatory.`
        : 'Everything checked is ready.',
  );
  return `${lines.join('\n')}\n`;
}

/**
 * Whether `version` satisfies an `engines`-style range. Supports
 * comparators (`>=`, `>`, `<=`, `<`, `=` or none) on `major[.minor[.patch]]`,
 * several separated by spaces (all must hold) and alternatives with `||`.
 *
 * @param version - For example `22.12.0` (a leading `v` is ignored).
 * @param range - For example `>=22.12.0`.
 * @returns `undefined` when the range uses syntax this does not understand (`^`, `~`, `x`).
 *
 * @example
 * ```ts
 * import { satisfiesRange } from 'prismtest';
 *
 * satisfiesRange('22.11.0', '>=22.12.0'); // false
 * satisfiesRange('24.1.0', '>=22.12.0 <25 || >=26'); // true
 * ```
 */
export function satisfiesRange(version: string, range: string): boolean | undefined {
  const have = parseVersion(version);
  if (have === undefined) return undefined;
  let anyTrue = false;
  for (const alternative of range.split('||')) {
    const comparators = alternative.trim().split(/\s+/).filter((c) => c !== '');
    if (comparators.length === 0) return undefined;
    let all = true;
    for (const comparator of comparators) {
      const match = /^(>=|<=|>|<|=)?v?(\d+(?:\.\d+){0,2})$/.exec(comparator);
      const want = parseVersion(match?.[2] ?? '');
      if (match === null || want === undefined) return undefined;
      const cmp = compare(have, want);
      const op = match[1] ?? '=';
      const holds =
        op === '>=' ? cmp >= 0 : op === '>' ? cmp > 0 : op === '<=' ? cmp <= 0 : op === '<' ? cmp < 0 : cmp === 0;
      if (!holds) all = false;
    }
    if (all) anyTrue = true;
  }
  return anyTrue;
}

function parseVersion(text: string): [number, number, number] | undefined {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(text.trim());
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compare(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 3; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function describeFailure(r: CommandResult): string {
  if (r.error === 'ENOENT') return '';
  if (r.error === 'ETIMEDOUT') return ` (no answer within ${DOCTOR_COMMAND_TIMEOUT_MS / 1000} s)`;
  if (r.error !== undefined) return ` (${r.error})`;
  const said = `${r.stderr}\n${r.stdout}`.trim().split(/\r?\n/)[0] ?? '';
  return ` (exit code ${String(r.status)}${said === '' ? '' : `: ${said}`})`;
}

function ownEngines(): string | undefined {
  try {
    // ../package.json from both src/ and dist/.
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      engines?: { node?: unknown };
    };
    return typeof pkg.engines?.node === 'string' ? pkg.engines.node : undefined;
  } catch {
    return undefined;
  }
}

function hasTypeStripping(): boolean {
  const features = process.features as { typescript?: unknown };
  return features.typescript === 'strip' || features.typescript === 'transform';
}

function defaultIsExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultRun(command: string, args: readonly string[], platform: NodeJS.Platform): CommandResult {
  // npm and pnpm are .cmd shims on Windows, which only a shell runs. The arguments are
  // fixed strings of ours, never user input.
  const viaShell = platform === 'win32' && (command === 'npm' || command === 'pnpm');
  const result = viaShell
    ? spawnSync([command, ...args].join(' '), {
        shell: true,
        encoding: 'utf8',
        timeout: DOCTOR_COMMAND_TIMEOUT_MS,
        windowsHide: true,
      })
    : spawnSync(command, [...args], {
        encoding: 'utf8',
        timeout: DOCTOR_COMMAND_TIMEOUT_MS,
        windowsHide: true,
      });
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(result.error === undefined ? {} : { error: code ?? result.error.message }),
  };
}
