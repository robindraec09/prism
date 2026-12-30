import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { posix, win32 } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { androidSdkRoot, parseDevices } from './adb.js';

/**
 * Android emulator management (EMU-1): list, create, boot, shut down, wipe and delete AVDs with
 * the SDK's own tools (`emulator`, `avdmanager`, `adb`). No dependencies; every tool runs without
 * a shell, except `.bat`/`.cmd` files on Windows, which only `cmd.exe` can run (see {@link runTool}).
 * Design: docs/design/emulators.md.
 */

/** Why an emulator operation failed. `fix` says what the user can do about it. */
export type EmulatorErrorCode =
  | 'SDK_NOT_FOUND'
  | 'TOOL_MISSING'
  | 'INVALID_ARGUMENT'
  | 'AVD_NOT_FOUND'
  | 'AVD_EXISTS'
  | 'AVD_RUNNING'
  | 'SYSTEM_IMAGE_MISSING'
  | 'NO_FREE_PORT'
  | 'BOOT_FAILED'
  | 'BOOT_TIMEOUT'
  | 'SHUTDOWN_TIMEOUT'
  | 'TOOL_FAILED';

/**
 * Error from {@link Emulators}. `code` is stable; `fix`, when set, is a hint for the user.
 *
 * @example
 * ```ts
 * try {
 *   await emulators.boot('Pixel_API_34');
 * } catch (e) {
 *   if (e instanceof EmulatorError && e.code === 'AVD_NOT_FOUND') console.error(e.fix);
 * }
 * ```
 */
export class EmulatorError extends Error {
  readonly code: EmulatorErrorCode;
  readonly fix: string | undefined;

  constructor(code: EmulatorErrorCode, message: string, fix?: string) {
    super(message);
    this.name = 'EmulatorError';
    this.code = code;
    this.fix = fix;
  }
}

/** Paths of the SDK tools. Each is where the tool should be; it may not exist. */
export interface SdkTools {
  readonly sdkRoot: string;
  readonly emulator: string;
  readonly adb: string;
  /** Undefined when no command-line tools are installed. */
  readonly avdmanager: string | undefined;
}

/**
 * Finds the SDK tools under the SDK root: `emulator/emulator`, `platform-tools/adb`, and
 * `avdmanager` from `cmdline-tools/latest/bin`, else the newest other `cmdline-tools/<version>/bin`,
 * else the legacy `tools/bin`. Returns undefined when neither `ANDROID_HOME` nor
 * `ANDROID_SDK_ROOT` is set.
 *
 * @example
 * ```ts
 * resolveSdkTools({ ANDROID_HOME: '/opt/android-sdk' }, 'linux');
 * // { sdkRoot: '/opt/android-sdk', emulator: '/opt/android-sdk/emulator/emulator', … }
 * ```
 */
export function resolveSdkTools(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  fs: { isFile(path: string): boolean; listDirectory(path: string): string[] } = realFs,
): SdkTools | undefined {
  const sdk = androidSdkRoot(env);
  if (sdk === undefined) return undefined;
  const win = platform === 'win32';
  const path = win ? win32 : posix;
  const exe = win ? '.exe' : '';
  const avdmanagerName = win ? 'avdmanager.bat' : 'avdmanager';
  const cmdlineTools = path.join(sdk.path, 'cmdline-tools');
  const versions = fs
    .listDirectory(cmdlineTools)
    .filter((v) => v !== 'latest')
    .sort(compareVersionNames)
    .reverse();
  const candidates = [
    path.join(cmdlineTools, 'latest', 'bin', avdmanagerName),
    ...versions.map((v) => path.join(cmdlineTools, v, 'bin', avdmanagerName)),
    path.join(sdk.path, 'tools', 'bin', avdmanagerName),
  ];
  return {
    sdkRoot: sdk.path,
    emulator: path.join(sdk.path, 'emulator', `emulator${exe}`),
    adb: path.join(sdk.path, 'platform-tools', `adb${exe}`),
    avdmanager: candidates.find((c) => fs.isFile(c)),
  };
}

/** `13.0` < `16.0` < `16.0-alpha`-free sorting of `cmdline-tools/<version>` directory names. */
function compareVersionNames(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return a.localeCompare(b);
}

/**
 * Where AVDs live: `ANDROID_AVD_HOME`, else `ANDROID_USER_HOME/avd`, else
 * `ANDROID_EMULATOR_HOME/avd` (deprecated by Google, still honoured), else `~/.android/avd`.
 * Outside Windows, newer SDK tools use `$XDG_CONFIG_HOME/.android/avd` when `XDG_CONFIG_HOME` is
 * set (GitHub's Linux runners set it), so that directory wins when it exists and
 * `~/.android/avd` does not. {@link Emulators} passes the result to every tool as
 * `ANDROID_AVD_HOME`, so Prism and the tools always agree.
 *
 * @example
 * ```ts
 * avdHome({ ANDROID_AVD_HOME: '/ci/avd' }); // '/ci/avd'
 * avdHome({}, 'linux', '/home/me'); // '/home/me/.android/avd'
 * ```
 */
export function avdHome(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  isDirectory: (path: string) => boolean = realFs.isDirectory,
): string {
  const path = platform === 'win32' ? win32 : posix;
  const set = (name: string) => {
    const v = env[name];
    return v !== undefined && v !== '' ? v : undefined;
  };
  const avd = set('ANDROID_AVD_HOME');
  if (avd !== undefined) return avd;
  const user = set('ANDROID_USER_HOME') ?? set('ANDROID_EMULATOR_HOME');
  if (user !== undefined) return path.join(user, 'avd');
  const classic = path.join(home, '.android', 'avd');
  const xdg = platform === 'win32' ? undefined : set('XDG_CONFIG_HOME');
  if (xdg !== undefined) {
    const xdgAvd = path.join(xdg, '.android', 'avd');
    if (isDirectory(xdgAvd) && !isDirectory(classic)) return xdgAvd;
  }
  return classic;
}

/** An AVD as described by its `<name>.ini` and `config.ini`. */
export interface AvdInfo {
  readonly name: string;
  /** The `<name>.avd` directory. */
  readonly path: string;
  /** From `image.sysdir.1`, for example `system-images;android-34;google_apis;x86_64`. */
  readonly systemImage?: string;
  /** From `image.sysdir.1` (`android-34` → 34); undefined for preview images such as `android-VanillaIceCream`. */
  readonly apiLevel?: number;
  /** `tag.id`, for example `google_apis`. */
  readonly tag?: string;
  /** `abi.type`, for example `x86_64`. */
  readonly abi?: string;
  /** `hw.device.name`, for example `pixel_6`. */
  readonly device?: string;
}

/**
 * Parses an `.ini` file of the SDK (`key=value` lines; `#` comments).
 *
 * @example
 * ```ts
 * parseIni('path=/avd/a.avd\ntarget=android-34\n'); // { path: '/avd/a.avd', target: 'android-34' }
 * ```
 */
export function parseIni(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Builds an {@link AvdInfo} from an AVD's `config.ini`.
 *
 * @example
 * ```ts
 * avdInfoFromConfig('a', '/avd/a.avd', 'image.sysdir.1=system-images/android-34/google_apis/x86_64/\n');
 * // { name: 'a', path: '/avd/a.avd', systemImage: 'system-images;android-34;google_apis;x86_64', apiLevel: 34, … }
 * ```
 */
export function avdInfoFromConfig(name: string, path: string, configIni: string): AvdInfo {
  const config = parseIni(configIni);
  const sysdir = config['image.sysdir.1']?.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = sysdir?.split('/') ?? [];
  const systemImage =
    parts.length === 4 && parts[0] === 'system-images' ? parts.join(';') : undefined;
  const platform = parts[1];
  const api = platform === undefined ? undefined : /^android-(\d+)$/.exec(platform)?.[1];
  const info: {
    -readonly [K in keyof AvdInfo]: AvdInfo[K];
  } = { name, path };
  if (systemImage !== undefined) info.systemImage = systemImage;
  if (api !== undefined) info.apiLevel = Number(api);
  const tag = config['tag.id'] ?? parts[2];
  if (tag !== undefined) info.tag = tag;
  const abi = config['abi.type'] ?? parts[3];
  if (abi !== undefined) info.abi = abi;
  if (config['hw.device.name'] !== undefined) info.device = config['hw.device.name'];
  return info;
}

/** An installed system image, `system-images/<platform>/<tag>/<abi>` of the SDK. */
export interface SystemImage {
  /** The sdkmanager package, for example `system-images;android-34;google_apis;x86_64`. */
  readonly package: string;
  readonly platform: string;
  readonly apiLevel?: number;
  readonly tag: string;
  readonly abi: string;
}

/**
 * Lists the system images installed in an SDK: every `system-images/<platform>/<tag>/<abi>`
 * directory that holds a `system.img` or a `package.xml`.
 *
 * @example
 * ```ts
 * listSystemImages('/opt/android-sdk').map((i) => i.package);
 * // ['system-images;android-34;google_apis;x86_64']
 * ```
 */
export function listSystemImages(
  sdkRoot: string,
  fs: { listDirectory(path: string): string[]; isFile(path: string): boolean } = realFs,
  platform: NodeJS.Platform = process.platform,
): SystemImage[] {
  const path = platform === 'win32' ? win32 : posix;
  const root = path.join(sdkRoot, 'system-images');
  const images: SystemImage[] = [];
  for (const plat of fs.listDirectory(root).sort()) {
    for (const tag of fs.listDirectory(path.join(root, plat)).sort()) {
      for (const abi of fs.listDirectory(path.join(root, plat, tag)).sort()) {
        const dir = path.join(root, plat, tag, abi);
        if (!fs.isFile(path.join(dir, 'system.img')) && !fs.isFile(path.join(dir, 'package.xml'))) {
          continue;
        }
        const api = /^android-(\d+)$/.exec(plat)?.[1];
        images.push({
          package: `system-images;${plat};${tag};${abi}`,
          platform: plat,
          ...(api === undefined ? {} : { apiLevel: Number(api) }),
          tag,
          abi,
        });
      }
    }
  }
  return images;
}

/**
 * The system-image ABIs this host can run with hardware acceleration (`process.arch`): `x86_64`
 * and `x86` on x64, `arm64-v8a` on arm64, none elsewhere.
 *
 * @example
 * ```ts
 * hostAbis('arm64'); // ['arm64-v8a']
 * ```
 */
export function hostAbis(arch: string = process.arch): string[] {
  if (arch === 'x64') return ['x86_64', 'x86'];
  if (arch === 'arm64') return ['arm64-v8a'];
  return [];
}

/** Outcome of `emulator -accel-check`. */
export interface AccelCheck {
  /** True when the emulator reports status 0 (acceleration usable). */
  readonly usable: boolean;
  /** The emulator's status number; undefined when the output had none. */
  readonly status?: number;
  /** The emulator's explanation, for example `KVM (version 12) is installed and usable.` */
  readonly message: string;
}

/**
 * Parses `emulator -accel-check`, which prints `accel:`, a status number (0 means usable), a
 * message, and `accel`. Lines outside that block (for example `INFO |` logging) are ignored.
 *
 * @example
 * ```ts
 * parseAccelCheck('accel:\n0\nKVM (version 12) is installed and usable.\naccel\n');
 * // { usable: true, status: 0, message: 'KVM (version 12) is installed and usable.' }
 * ```
 */
export function parseAccelCheck(output: string): AccelCheck {
  const lines = output.split(/\r?\n/).map((l) => l.trim());
  const start = lines.indexOf('accel:');
  const block = start === -1 ? lines : lines.slice(start + 1);
  const end = block.indexOf('accel');
  const body = (end === -1 ? block : block.slice(0, end)).filter((l) => l !== '');
  const first = body[0];
  if (first !== undefined && /^\d+$/.test(first)) {
    const status = Number(first);
    return { usable: status === 0, status, message: body.slice(1).join(' ') };
  }
  return { usable: false, message: body.join(' ') };
}

/** An emulator that adb sees, with the AVD it runs. */
export interface RunningEmulator {
  /** AVD name, from `adb emu avd name`; undefined if the console did not answer. */
  readonly name: string | undefined;
  /** adb serial, `emulator-<port>`. */
  readonly serial: string;
  /** Console port; the adb port is `port + 1`. */
  readonly port: number;
  /** adb state: `device`, `offline`, … */
  readonly state: string;
  /** Process ID, when this {@link Emulators} instance started it. */
  readonly pid?: number;
  /** Emulator output, when this instance started it. */
  readonly logPath?: string;
}

/** {@link AvdInfo} plus whether it is running. */
export interface AvdStatus extends AvdInfo {
  /** The running emulator for this AVD, if any. */
  readonly running?: RunningEmulator;
}

/** Options of {@link Emulators.create}. */
export interface CreateAvdOptions {
  /** AVD name: letters, digits, `.`, `_` and `-`. */
  readonly name: string;
  /** sdkmanager package of an installed image, for example `system-images;android-34;google_apis;x86_64`. */
  readonly systemImage: string;
  /** Hardware profile ID from `avdmanager list device`, for example `pixel_6`. Default: avdmanager's. */
  readonly device?: string;
  /** Replace an AVD of the same name. Default false (an existing AVD is an `AVD_EXISTS` error). */
  readonly force?: boolean;
}

/** Options of {@link Emulators.boot}. */
export interface BootOptions {
  /** No window and no audio (`-no-window -no-audio`). Default true. */
  readonly headless?: boolean;
  /** Console port (even, 5554–5682). Default: the first free one from 5554. */
  readonly port?: number;
  /** Erase user data on this boot (`-wipe-data`). Default false. */
  readonly wipeData?: boolean;
  /** Use Quick Boot snapshots. False boots cold and saves none (`-no-snapshot`). Default true. */
  readonly quickBoot?: boolean;
  /** `-gpu` mode, for example `swiftshader_indirect` on machines without a GPU. Default: the emulator's. */
  readonly gpu?: string;
  /** More emulator arguments, appended as given. */
  readonly extraArgs?: readonly string[];
  /** How long to wait for `sys.boot_completed`. Default 300 000 ms. */
  readonly timeoutMs?: number;
}

/** Options of {@link Emulators}. */
export interface EmulatorsOptions {
  /** Environment for tool lookup and for the tools themselves. Default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Tool paths, overriding {@link resolveSdkTools}. */
  readonly tools?: Partial<Omit<SdkTools, 'sdkRoot'>> & { readonly sdkRoot?: string };
  /** AVD directory. Default {@link avdHome}. The tools always get it as `ANDROID_AVD_HOME`. */
  readonly avdHome?: string;
  /** Interval between adb polls while booting or shutting down. Default 1000 ms. */
  readonly pollIntervalMs?: number;
  /** Directory for emulator logs. Default `os.tmpdir()`. */
  readonly logDir?: string;
  readonly platform?: NodeJS.Platform;
}

const AVD_NAME = /^[A-Za-z0-9._-]+$/;
const SYSTEM_IMAGE = /^system-images;[A-Za-z0-9._-]+;[A-Za-z0-9._-]+;[A-Za-z0-9._-]+$/;
const FIRST_PORT = 5554;
const LAST_PORT = 5682;

const realFs = {
  isDirectory(path: string): boolean {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
  isFile(path: string): boolean {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
  listDirectory(path: string): string[] {
    try {
      return readdirSync(path, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return [];
    }
  },
};

/** What a tool printed. `error` is set when it could not run at all (not found, timeout). */
export interface ToolResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

/** Characters `cmd.exe` would still interpret inside double quotes, or that cannot be quoted. */
const CMD_UNSAFE = /["%\r\n\0]/;

/**
 * Builds the `cmd.exe` arguments that run a `.bat`/`.cmd` file. Node refuses to spawn batch
 * files without a shell (CVE-2024-27980), and `avdmanager` on Windows is `avdmanager.bat`. Every
 * argument is double-quoted (batch files split unquoted arguments at `;`, which system-image
 * packages contain); arguments `cmd.exe` would still expand inside quotes are refused.
 *
 * @example
 * ```ts
 * cmdArgs('C:\\sdk\\avdmanager.bat', ['list', 'avd']);
 * // ['/d', '/s', '/v:off', '/c', '""C:\\sdk\\avdmanager.bat" "list" "avd""']
 * ```
 */
export function cmdArgs(file: string, args: readonly string[]): string[] {
  for (const a of [file, ...args]) {
    if (CMD_UNSAFE.test(a)) {
      throw new EmulatorError(
        'INVALID_ARGUMENT',
        `Cannot pass ${JSON.stringify(a)} to a batch file: it contains " or %`,
      );
    }
  }
  const line = [file, ...args].map((a) => `"${a}"`).join(' ');
  return ['/d', '/s', '/v:off', '/c', `"${line}"`];
}

function isBatch(file: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' && /\.(bat|cmd)$/i.test(file);
}

/**
 * Runs an SDK tool without a shell and collects its output; never rejects. Batch files on Windows
 * run through `cmd.exe` with {@link cmdArgs}.
 *
 * @example
 * ```ts
 * const r = await runTool('/sdk/emulator/emulator', ['-version'], { timeoutMs: 10_000 });
 * ```
 */
export function runTool(
  file: string,
  args: readonly string[],
  opts: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly input?: string;
    readonly timeoutMs?: number;
    readonly platform?: NodeJS.Platform;
  } = {},
): Promise<ToolResult> {
  const platform = opts.platform ?? process.platform;
  return new Promise((resolve) => {
    let command = file;
    let argv = [...args];
    const batch = isBatch(file, platform);
    if (batch) {
      try {
        argv = cmdArgs(file, args);
      } catch (e) {
        resolve({ code: null, stdout: '', stderr: '', error: (e as Error).message });
        return;
      }
      command = process.env['ComSpec'] ?? 'cmd.exe';
    }
    const child = spawn(command, argv, {
      env: { ...(opts.env ?? process.env) },
      windowsHide: true,
      windowsVerbatimArguments: batch,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let error: string | undefined;
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    const timer =
      opts.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            error = `no answer within ${opts.timeoutMs}ms`;
            child.kill();
          }, opts.timeoutMs);
    child.on('error', (e: NodeJS.ErrnoException) => {
      error ??= e.code === 'ENOENT' ? 'not found' : e.message;
    });
    child.on('close', (code) => {
      if (timer !== undefined) clearTimeout(timer);
      resolve(
        error === undefined ? { code, stdout, stderr } : { code: null, stdout, stderr, error },
      );
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.input ?? '');
  });
}

function explain(result: ToolResult): string {
  if (result.error !== undefined) return result.error;
  const text = (result.stderr.trim() || result.stdout.trim()).split(/\r?\n/).slice(-5).join(' ');
  return `exit code ${String(result.code)}${text === '' ? '' : `: ${text}`}`;
}

function tail(path: string, lines = 20): string {
  try {
    return readFileSync(path, 'utf8').split(/\r?\n/).slice(-lines).join('\n').trim();
  } catch {
    return '';
  }
}

function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

/** How long a stopped emulator gets to exit after SIGTERM, and again after SIGKILL. */
const KILL_GRACE_MS = 5000;

interface Started {
  readonly pid: number | undefined;
  /** Whether it leads its own process group (spawned detached on Linux and macOS). */
  readonly group: boolean;
  readonly logPath: string;
  exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  readonly exited: Promise<void>;
}

/**
 * Manages Android emulators with the SDK's tools (EMU-1).
 *
 * @example
 * ```ts
 * const emulators = new Emulators();
 * await emulators.create({ name: 'prism-34', systemImage: 'system-images;android-34;google_apis;x86_64', device: 'pixel_6' });
 * const emu = await emulators.boot('prism-34'); // headless; resolves once sys.boot_completed is 1
 * // … run tests against emu.serial …
 * await emulators.shutdown(emu.serial);
 * emulators.wipe('prism-34');
 * ```
 */
export class Emulators {
  readonly tools: SdkTools | undefined;
  readonly avdHome: string;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly toolEnv: Readonly<Record<string, string | undefined>>;
  private readonly platform: NodeJS.Platform;
  private readonly pollMs: number;
  private readonly logDir: string;
  private readonly started = new Map<string, Started>();

  constructor(opts: EmulatorsOptions = {}) {
    this.env = opts.env ?? process.env;
    this.platform = opts.platform ?? process.platform;
    const found = resolveSdkTools(this.env, this.platform);
    const sdkRoot = opts.tools?.sdkRoot ?? found?.sdkRoot;
    this.tools =
      sdkRoot === undefined
        ? undefined
        : {
            sdkRoot,
            emulator: opts.tools?.emulator ?? found?.emulator ?? '',
            adb: opts.tools?.adb ?? found?.adb ?? '',
            avdmanager: opts.tools?.avdmanager ?? found?.avdmanager,
          };
    this.avdHome = opts.avdHome ?? avdHome(this.env, this.platform);
    // Every tool gets the AVD home Prism uses, so avdmanager, the emulator and listAvds() agree.
    this.toolEnv = { ...this.env, ANDROID_AVD_HOME: this.avdHome };
    this.pollMs = opts.pollIntervalMs ?? 1000;
    this.logDir = opts.logDir ?? tmpdir();
  }

  private sdk(): SdkTools {
    if (this.tools === undefined) {
      throw new EmulatorError(
        'SDK_NOT_FOUND',
        'The Android SDK was not found: ANDROID_HOME and ANDROID_SDK_ROOT are not set',
        'Install the Android SDK and set ANDROID_HOME to its directory. Run "prism doctor" to check.',
      );
    }
    return this.tools;
  }

  private path() {
    return this.platform === 'win32' ? win32 : posix;
  }

  private run(
    file: string,
    args: readonly string[],
    opts: { input?: string; timeoutMs?: number } = {},
  ) {
    return runTool(file, args, { ...opts, env: this.toolEnv, platform: this.platform });
  }

  private adb(args: readonly string[], timeoutMs = 30_000) {
    return this.run(this.sdk().adb, args, { timeoutMs });
  }

  /**
   * The AVDs in {@link Emulators.avdHome}, sorted by name, read from their `.ini` files (no tool
   * runs, so this works without Java).
   *
   * @example
   * ```ts
   * new Emulators().listAvds().map((a) => `${a.name}: API ${a.apiLevel}`);
   * ```
   */
  listAvds(): AvdInfo[] {
    const path = this.path();
    let entries: string[];
    try {
      entries = readdirSync(this.avdHome);
    } catch {
      return [];
    }
    const avds: AvdInfo[] = [];
    for (const file of entries.sort()) {
      if (!file.endsWith('.ini')) continue;
      const name = file.slice(0, -'.ini'.length);
      let ini: Record<string, string>;
      try {
        ini = parseIni(readFileSync(path.join(this.avdHome, file), 'utf8'));
      } catch {
        continue;
      }
      const dir = ini['path'] ?? path.join(this.avdHome, `${name}.avd`);
      let config = '';
      try {
        config = readFileSync(path.join(dir, 'config.ini'), 'utf8');
      } catch {
        if (!existsSync(dir)) continue;
      }
      avds.push(avdInfoFromConfig(name, dir, config));
    }
    return avds;
  }

  /**
   * The emulators adb sees (serials `emulator-<port>`), with their AVD names.
   *
   * @example
   * ```ts
   * const running = await new Emulators().running();
   * running.find((r) => r.name === 'prism-34')?.serial; // 'emulator-5554'
   * ```
   */
  async running(): Promise<RunningEmulator[]> {
    const result = await this.adb(['devices', '-l']);
    if (result.error !== undefined || result.code !== 0) {
      throw new EmulatorError('TOOL_FAILED', `adb devices failed (${explain(result)})`);
    }
    const out: RunningEmulator[] = [];
    for (const d of parseDevices(result.stdout)) {
      const port = /^emulator-(\d+)$/.exec(d.serial)?.[1];
      if (port === undefined) continue;
      const answer = await this.adb(['-s', d.serial, 'emu', 'avd', 'name'], 10_000);
      const first = answer.code === 0 ? answer.stdout.split(/\r?\n/)[0]?.trim() : undefined;
      const started = this.started.get(d.serial);
      out.push({
        name: first === undefined || first === '' || first === 'OK' ? undefined : first,
        serial: d.serial,
        port: Number(port),
        state: d.state,
        ...(started?.pid === undefined ? {} : { pid: started.pid }),
        ...(started === undefined ? {} : { logPath: started.logPath }),
      });
    }
    return out;
  }

  /**
   * {@link Emulators.listAvds} with each AVD's running emulator, if any.
   *
   * @example
   * ```ts
   * for (const avd of await new Emulators().list()) console.log(avd.name, avd.running?.serial ?? 'stopped');
   * ```
   */
  async list(): Promise<AvdStatus[]> {
    const avds = this.listAvds();
    const running = this.tools === undefined || avds.length === 0 ? [] : await this.running();
    return avds.map((a) => {
      const r = running.find((e) => e.name === a.name);
      return r === undefined ? a : { ...a, running: r };
    });
  }

  private findAvd(name: string): AvdInfo {
    checkName(name);
    const avd = this.listAvds().find((a) => a.name === name);
    if (avd === undefined) {
      throw new EmulatorError(
        'AVD_NOT_FOUND',
        `No AVD named "${name}" in ${this.avdHome}`,
        'List the AVDs with "emulator -list-avds", or create one with avdmanager.',
      );
    }
    return avd;
  }

  /**
   * Creates an AVD with `avdmanager create avd`. The system image must be installed already;
   * Prism never downloads SDK packages or accepts licences for you.
   *
   * @example
   * ```ts
   * await emulators.create({ name: 'prism-29', systemImage: 'system-images;android-29;default;x86_64' });
   * ```
   */
  async create(opts: CreateAvdOptions): Promise<AvdInfo> {
    checkName(opts.name);
    if (!SYSTEM_IMAGE.test(opts.systemImage)) {
      throw new EmulatorError(
        'INVALID_ARGUMENT',
        `Not a system image package: "${opts.systemImage}"`,
        'Use the sdkmanager package name, for example system-images;android-34;google_apis;x86_64.',
      );
    }
    if (opts.device !== undefined && !AVD_NAME.test(opts.device)) {
      throw new EmulatorError('INVALID_ARGUMENT', `Invalid device profile "${opts.device}"`);
    }
    const sdk = this.sdk();
    const imageDir = this.path().join(sdk.sdkRoot, ...opts.systemImage.split(';'));
    if (!existsSync(imageDir)) {
      throw new EmulatorError(
        'SYSTEM_IMAGE_MISSING',
        `System image ${opts.systemImage} is not installed in ${sdk.sdkRoot}`,
        `Install it with: sdkmanager "${opts.systemImage}"`,
      );
    }
    if (!opts.force && this.listAvds().some((a) => a.name === opts.name)) {
      throw new EmulatorError(
        'AVD_EXISTS',
        `An AVD named "${opts.name}" already exists`,
        'Pick another name, or pass force: true to replace it.',
      );
    }
    if (sdk.avdmanager === undefined) {
      throw new EmulatorError(
        'TOOL_MISSING',
        `avdmanager not found under ${sdk.sdkRoot}/cmdline-tools`,
        'Install the command-line tools: sdkmanager "cmdline-tools;latest" (or in Android Studio: SDK Manager > SDK Tools > Android SDK Command-line Tools).',
      );
    }
    mkdirSync(this.avdHome, { recursive: true });
    const args = ['create', 'avd', '-n', opts.name, '-k', opts.systemImage];
    if (opts.device !== undefined) args.push('-d', opts.device);
    if (opts.force) args.push('--force');
    // avdmanager asks "Do you wish to create a custom hardware profile? [no]"; answer it.
    const result = await this.run(sdk.avdmanager, args, { input: 'no\n', timeoutMs: 120_000 });
    if (result.error !== undefined || result.code !== 0) {
      throw new EmulatorError(
        'TOOL_FAILED',
        `avdmanager create avd failed (${explain(result)})`,
        'avdmanager needs Java 17 or newer; run "prism doctor" to check.',
      );
    }
    const created = this.listAvds().find((a) => a.name === opts.name);
    if (created === undefined) {
      // avdmanager said it worked, but wrote somewhere else (another AVD home) or not at all.
      const said = `${result.stdout}\n${result.stderr}`.trim().split(/\r?\n/).slice(-10).join('\n');
      throw new EmulatorError(
        'TOOL_FAILED',
        `avdmanager exited 0, but no AVD "${opts.name}" is in ${this.avdHome}${said === '' ? '' : `. avdmanager printed:\n${said}`}`,
        'Set ANDROID_AVD_HOME so avdmanager and Prism use the same AVD directory.',
      );
    }
    return created;
  }

  /**
   * Deletes an AVD with `avdmanager delete avd`. It must not be running.
   *
   * @example
   * ```ts
   * await emulators.delete('prism-29');
   * ```
   */
  async delete(name: string): Promise<void> {
    this.findAvd(name);
    await this.ensureStopped(name);
    const avdmanager = this.sdk().avdmanager;
    if (avdmanager === undefined) {
      throw new EmulatorError(
        'TOOL_MISSING',
        'avdmanager not found',
        'Install the command-line tools: sdkmanager "cmdline-tools;latest".',
      );
    }
    const result = await this.run(avdmanager, ['delete', 'avd', '-n', name], { timeoutMs: 60_000 });
    if (result.error !== undefined || result.code !== 0) {
      throw new EmulatorError('TOOL_FAILED', `avdmanager delete avd failed (${explain(result)})`);
    }
  }

  private async ensureStopped(name: string): Promise<void> {
    if (this.tools === undefined) return;
    const running = (await this.running()).find((r) => r.name === name);
    if (running !== undefined) {
      throw new EmulatorError(
        'AVD_RUNNING',
        `AVD "${name}" is running as ${running.serial}`,
        `Shut it down first (adb -s ${running.serial} emu kill).`,
      );
    }
  }

  private async freePort(running: readonly RunningEmulator[]): Promise<number> {
    const used = new Set(running.map((r) => r.port));
    for (let port = FIRST_PORT; port <= LAST_PORT; port += 2) {
      if (used.has(port)) continue;
      if ((await portIsFree(port)) && (await portIsFree(port + 1))) return port;
    }
    throw new EmulatorError(
      'NO_FREE_PORT',
      `No free emulator console port between ${FIRST_PORT} and ${LAST_PORT}`,
      'Shut down emulators you no longer need.',
    );
  }

  /**
   * Boots an AVD (headless by default) and resolves once adb reports it as `device` and
   * `sys.boot_completed` is `1`. If the AVD is already running, waits for that emulator to finish
   * booting and returns it instead of starting a second one. The emulator keeps running after this
   * process exits; stop it with {@link Emulators.shutdown}.
   *
   * @example
   * ```ts
   * const emu = await emulators.boot('prism-34', { quickBoot: false, timeoutMs: 240_000 });
   * emu.serial; // 'emulator-5554'
   * ```
   */
  async boot(name: string, opts: BootOptions = {}): Promise<RunningEmulator> {
    this.findAvd(name);
    const sdk = this.sdk();
    const timeoutMs = opts.timeoutMs ?? 300_000;
    const running = await this.running();
    const existing = running.find((r) => r.name === name);
    if (existing !== undefined) {
      if (opts.wipeData) {
        throw new EmulatorError(
          'AVD_RUNNING',
          `AVD "${name}" is already running as ${existing.serial}; cannot wipe its data`,
          'Shut it down first.',
        );
      }
      await this.waitForBoot(existing.serial, Date.now() + timeoutMs, undefined);
      return { ...existing, state: 'device' };
    }
    if (!existsSync(sdk.emulator)) {
      throw new EmulatorError(
        'TOOL_MISSING',
        `No emulator at ${sdk.emulator}`,
        'Install the emulator: sdkmanager "emulator" (or in Android Studio: SDK Manager > SDK Tools > Android Emulator).',
      );
    }
    const port = opts.port ?? (await this.freePort(running));
    if (!Number.isInteger(port) || port % 2 !== 0 || port < FIRST_PORT || port > LAST_PORT) {
      throw new EmulatorError(
        'INVALID_ARGUMENT',
        `Emulator console port must be even, ${FIRST_PORT}–${LAST_PORT}`,
      );
    }
    const serial = `emulator-${port}`;
    const args = ['-avd', name, '-port', String(port), '-no-boot-anim'];
    if (opts.headless !== false) args.push('-no-window', '-no-audio');
    if (opts.wipeData) args.push('-wipe-data');
    if (opts.quickBoot === false) args.push('-no-snapshot');
    if (opts.gpu !== undefined) args.push('-gpu', opts.gpu);
    args.push(...(opts.extraArgs ?? []));

    const started = this.spawnEmulator(sdk.emulator, args, name, port);
    this.started.set(serial, started);
    try {
      await this.waitForBoot(serial, Date.now() + timeoutMs, started);
    } catch (e) {
      if (started.exit === undefined) await this.killStarted(started);
      this.started.delete(serial);
      throw e;
    }
    return {
      name,
      serial,
      port,
      state: 'device',
      ...(started.pid === undefined ? {} : { pid: started.pid }),
      logPath: started.logPath,
    };
  }

  private spawnEmulator(
    file: string,
    args: readonly string[],
    name: string,
    port: number,
  ): Started {
    const logPath = this.path().join(this.logDir, `prism-emulator-${name}-${port}.log`);
    const fd = openSync(logPath, 'w');
    const batch = isBatch(file, this.platform);
    let child;
    try {
      child = spawn(
        batch ? (process.env['ComSpec'] ?? 'cmd.exe') : file,
        batch ? cmdArgs(file, args) : [...args],
        {
          // Its own process group (POSIX) or outside Node's kill-on-close job (Windows), so it
          // outlives this process: reuse across runs (EMU-3). Not for a batch file on Windows: a
          // detached cmd.exe has no console, so the program it starts gets a new console instead
          // of the log file as its output. Real emulators are emulator.exe and always detach.
          detached: !batch,
          stdio: ['ignore', fd, fd],
          env: { ...this.toolEnv },
          windowsHide: true,
          windowsVerbatimArguments: batch,
        },
      );
    } finally {
      closeSync(fd);
    }
    const started: Started = {
      pid: child.pid,
      group: !batch && process.platform !== 'win32',
      logPath,
      exit: undefined,
      exited: new Promise<void>((resolve) => {
        child.on('exit', (code, signal) => {
          started.exit = { code, signal };
          resolve();
        });
        child.on('error', () => {
          started.exit ??= { code: null, signal: null };
          resolve();
        });
      }),
    };
    child.unref();
    return started;
  }

  /**
   * Stops an emulator this instance started that did not boot, with everything it started: the
   * whole process group on Linux and macOS (the launcher leads it, and qemu runs in it), the
   * process tree on Windows (`taskkill /T /F`). SIGTERM first, SIGKILL after a grace period. Waits,
   * bounded, until the processes are gone, so the console port and the AVD's lock files are free
   * when `boot()` rejects.
   */
  private async killStarted(started: Started): Promise<void> {
    const pid = started.pid;
    if (pid === undefined) return;
    if (process.platform === 'win32') {
      await runTool('taskkill', ['/PID', String(pid), '/T', '/F'], { timeoutMs: KILL_GRACE_MS });
      await Promise.race([started.exited, sleep(KILL_GRACE_MS, undefined, { ref: false })]);
      return;
    }
    const target = started.group ? -pid : pid;
    const send = (signal: NodeJS.Signals): void => {
      try {
        process.kill(target, signal);
      } catch {
        // Already gone.
      }
    };
    const alive = (): boolean => {
      try {
        process.kill(target, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EPERM';
      }
    };
    const waitGone = async (ms: number): Promise<boolean> => {
      const end = Date.now() + ms;
      while (alive()) {
        if (Date.now() >= end) return false;
        await sleep(50);
      }
      return true;
    };
    send('SIGTERM');
    if (!(await waitGone(KILL_GRACE_MS))) {
      send('SIGKILL');
      await waitGone(KILL_GRACE_MS);
    }
    await Promise.race([started.exited, sleep(1000, undefined, { ref: false })]);
  }

  private async waitForBoot(serial: string, deadline: number, started: Started | undefined) {
    for (;;) {
      if (started?.exit !== undefined) {
        const log = tail(started.logPath);
        throw new EmulatorError(
          'BOOT_FAILED',
          `The emulator for ${serial} exited before it booted (exit code ${String(started.exit.code)})${log === '' ? '' : `:\n${log}`}`,
          'See the emulator log above; "prism doctor" checks acceleration and system images.',
        );
      }
      const devices = await this.adb(['devices']);
      if (devices.error !== undefined) {
        throw new EmulatorError(
          'TOOL_MISSING',
          `adb could not run (${devices.error})`,
          'Install platform-tools: sdkmanager "platform-tools".',
        );
      }
      const state = parseDevices(devices.stdout).find((d) => d.serial === serial)?.state;
      if (state === 'device') {
        const prop = await this.adb(
          ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'],
          10_000,
        );
        if (prop.code === 0 && prop.stdout.trim() === '1') return;
      }
      if (Date.now() >= deadline) {
        throw new EmulatorError(
          'BOOT_TIMEOUT',
          `${serial} did not finish booting in time (adb state: ${state ?? 'not listed'})${started === undefined ? '' : `; log: ${started.logPath}`}`,
          'Raise timeoutMs, check that acceleration works ("prism doctor"), or boot with quickBoot: false.',
        );
      }
      await sleep(this.pollMs);
    }
  }

  /**
   * Shuts an emulator down (`adb emu kill`) and waits until adb no longer lists it and, if this
   * instance started it, its process has exited. Accepts a serial or an AVD name. Resolves false
   * when nothing by that name or serial is running.
   *
   * @example
   * ```ts
   * await emulators.shutdown('emulator-5554');
   * await emulators.shutdown('prism-34', { timeoutMs: 60_000 });
   * ```
   */
  async shutdown(target: string, opts: { readonly timeoutMs?: number } = {}): Promise<boolean> {
    const running = await this.running();
    const emu = running.find((r) => r.serial === target) ?? running.find((r) => r.name === target);
    if (emu === undefined) return false;
    const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
    const started = this.started.get(emu.serial);
    const kill = await this.adb(['-s', emu.serial, 'emu', 'kill'], 10_000);
    if (kill.error !== undefined || kill.code !== 0) {
      throw new EmulatorError(
        'TOOL_FAILED',
        `adb -s ${emu.serial} emu kill failed (${explain(kill)})`,
      );
    }
    for (;;) {
      const devices = await this.adb(['devices']);
      const listed = parseDevices(devices.stdout).some((d) => d.serial === emu.serial);
      if (!listed && (started === undefined || started.exit !== undefined)) break;
      if (Date.now() >= deadline) {
        throw new EmulatorError(
          'SHUTDOWN_TIMEOUT',
          `${emu.serial} did not shut down in time`,
          started?.pid === undefined ? undefined : `Stop it by hand: kill ${started.pid}`,
        );
      }
      await sleep(this.pollMs);
    }
    this.started.delete(emu.serial);
    return true;
  }

  /**
   * Wipes an AVD's user data (a factory reset) by deleting its user-data, cache and snapshot
   * files; the next boot recreates them from the system image. The AVD must not be running.
   * Returns the deleted paths. To wipe while booting instead, use `boot(name, { wipeData: true })`.
   *
   * @example
   * ```ts
   * await emulators.wipe('prism-34'); // ['…/prism-34.avd/userdata-qemu.img', …]
   * ```
   */
  async wipe(name: string): Promise<string[]> {
    const avd = this.findAvd(name);
    await this.ensureStopped(name);
    const path = this.path();
    const removed: string[] = [];
    for (const entry of readdirSync(avd.path)) {
      if (!WIPE_ENTRY.test(entry)) continue;
      const full = path.join(avd.path, entry);
      rmSync(full, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      removed.push(full);
    }
    return removed;
  }
}

/**
 * Files of an AVD that hold user data or state derived from it: user data and its overlays,
 * cache, the encryption key, the SD card overlay (the blank `sdcard.img` itself is kept) and Quick
 * Boot snapshots.
 */
const WIPE_ENTRY =
  /^(userdata-qemu\.img(\.qcow2)?|userdata\.img\.qcow2|cache\.img(\.qcow2)?|encryptionkey\.img(\.qcow2)?|sdcard\.img\.qcow2|snapshots)$/;

function checkName(name: string): void {
  if (!AVD_NAME.test(name)) {
    throw new EmulatorError(
      'INVALID_ARGUMENT',
      `Invalid AVD name "${name}": use letters, digits, ".", "_" and "-"`,
    );
  }
}
