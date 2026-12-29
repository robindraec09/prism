import { execFile } from 'node:child_process';

/** One simulator from `xcrun simctl list devices -j`. */
export interface SimDevice {
  udid: string;
  name: string;
  /** `Booted`, `Shutdown`, … */
  state: string;
  isAvailable: boolean;
  /** For example `com.apple.CoreSimulator.SimRuntime.iOS-17-5`. */
  runtime: string;
  /** `[17, 5]` for iOS 17.5; `undefined` for non-iOS runtimes. */
  iosVersion: [number, number] | undefined;
}

/**
 * Parses an iOS runtime identifier.
 *
 * @example
 * ```ts
 * iosRuntimeVersion('com.apple.CoreSimulator.SimRuntime.iOS-17-5'); // [17, 5]
 * iosRuntimeVersion('com.apple.CoreSimulator.SimRuntime.watchOS-10-0'); // undefined
 * ```
 */
export function iosRuntimeVersion(runtime: string): [number, number] | undefined {
  const m = /\.SimRuntime\.iOS-(\d+)-(\d+)(?:-\d+)?$/.exec(runtime);
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2])];
}

/**
 * Parses the JSON of `xcrun simctl list devices -j`.
 *
 * @example
 * ```ts
 * const devices = parseSimDevices(await simctl.run(['list', 'devices', '-j']));
 * ```
 */
export function parseSimDevices(json: string): SimDevice[] {
  const parsed = JSON.parse(json) as { devices?: Record<string, unknown> };
  const out: SimDevice[] = [];
  for (const [runtime, list] of Object.entries(parsed.devices ?? {})) {
    if (!Array.isArray(list)) continue;
    for (const d of list as Record<string, unknown>[]) {
      if (typeof d['udid'] !== 'string' || typeof d['name'] !== 'string') continue;
      out.push({
        udid: d['udid'],
        name: d['name'],
        state: typeof d['state'] === 'string' ? d['state'] : 'Unknown',
        isAvailable: d['isAvailable'] !== false,
        runtime,
        iosVersion: iosRuntimeVersion(runtime),
      });
    }
  }
  return out;
}

function compareVersions(a: [number, number], b: [number, number]): number {
  return a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1];
}

/**
 * Picks the simulator to use: an available iPhone on iOS `minMajor` or later (IOS-2: 16+).
 * With `name`, only devices of that name. Prefers a booted device, then the newest runtime (the
 * oldest with `runtime: 'oldest'`, to cover the low end of IOS-2), then
 * plain model names (`iPhone 15` before `iPhone 15 Pro Max`), then name order, so runs on the
 * same machine pick the same device.
 *
 * @example
 * ```ts
 * const sim = pickSimulator(devices, { minMajor: 16 });
 * ```
 */
export function pickSimulator(
  devices: readonly SimDevice[],
  opts: { minMajor?: number; name?: string; runtime?: 'newest' | 'oldest' } = {},
): SimDevice | undefined {
  const minMajor = opts.minMajor ?? 16;
  const candidates = devices.filter(
    (d) =>
      d.isAvailable &&
      d.iosVersion !== undefined &&
      d.iosVersion[0] >= minMajor &&
      (opts.name === undefined ? d.name.startsWith('iPhone') : d.name === opts.name),
  );
  const plain = (d: SimDevice): number => (/^iPhone \d+$/.test(d.name) ? 0 : 1);
  candidates.sort(
    (a, b) =>
      Number(b.state === 'Booted') - Number(a.state === 'Booted') ||
      (opts.runtime === 'oldest' ? -1 : 1) *
        compareVersions(b.iosVersion ?? [0, 0], a.iosVersion ?? [0, 0]) ||
      plain(a) - plain(b) ||
      a.name.localeCompare(b.name, 'en'),
  );
  return candidates[0];
}

/** Runs a command and resolves with stdout. Injected in tests. */
export type CommandRunner = (
  file: string,
  args: readonly string[],
  opts?: { timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string }>;

/** Default {@link CommandRunner}: `execFile` with a 64 MiB output limit. */
export const execRunner: CommandRunner = (file, args, opts = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { maxBuffer: 64 * 1024 * 1024, timeout: opts.timeoutMs ?? 0, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          const e = new Error(
            `${file} ${args.join(' ')} failed: ${error.message}${stderr ? `\n${stderr.trim()}` : ''}`,
          ) as Error & { exitCode?: number | string | null; stderr?: string };
          e.exitCode = (error as NodeJS.ErrnoException & { code?: number | string }).code ?? null;
          e.stderr = stderr;
          reject(e);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });

/**
 * `xcrun simctl` wrapper (EMU-2 groundwork): list, boot, wait for boot, terminate, shut down and
 * the app data container.
 *
 * @example
 * ```ts
 * const simctl = new Simctl();
 * const sim = pickSimulator(await simctl.list());
 * await simctl.boot(sim.udid);
 * ```
 */
export class Simctl {
  constructor(private readonly runner: CommandRunner = execRunner) {}

  async run(args: readonly string[], timeoutMs?: number): Promise<string> {
    const { stdout } = await this.runner(
      'xcrun',
      ['simctl', ...args],
      timeoutMs !== undefined ? { timeoutMs } : {},
    );
    return stdout;
  }

  async list(): Promise<SimDevice[]> {
    return parseSimDevices(await this.run(['list', 'devices', '-j']));
  }

  /** Boots the device (an already booted device is fine) and waits until it has finished. */
  async boot(udid: string, timeoutMs = 300_000): Promise<void> {
    try {
      await this.run(['boot', udid], 60_000);
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      if (!/current state: Booted|Unable to boot device in current state: Booted/i.test(text)) {
        throw e;
      }
    }
    await this.run(['bootstatus', udid, '-b'], timeoutMs);
  }

  async shutdown(udid: string): Promise<void> {
    await this.run(['shutdown', udid]);
  }

  /** Terminates an app; an app that is not running is fine. */
  async terminate(udid: string, bundleId: string): Promise<void> {
    try {
      await this.run(['terminate', udid, bundleId]);
    } catch {
      // Not running.
    }
  }

  /** Path of an installed app's data container (its `Documents` folder is inside). */
  async appDataContainer(udid: string, bundleId: string): Promise<string> {
    return (await this.run(['get_app_container', udid, bundleId, 'data'])).trim();
  }
}
