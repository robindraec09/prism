/**
 * P1-36 end to end: drives {@link Emulators} on a real SDK (the `emulator lifecycle` job of
 * `.github/workflows/android-emulator.yml`). Creates an AVD, boots it headless, writes a marker
 * file into /data, shuts it down, wipes it, boots it again and checks the marker is gone, then
 * shuts it down and deletes the AVD. Exits non-zero on the first failed step.
 *
 * ```sh
 * node packages/android/dist/emulator-check.js --system-image "system-images;android-34;default;x86_64" \
 *   [--name prism-ci-lifecycle] [--device pixel_6] [--summary summary.md]
 * ```
 */
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { Emulators, runTool, type RunningEmulator } from './emulator.js';

/** Where the wipe marker goes: under /data, which a wipe resets. */
export const WIPE_MARKER = '/data/local/tmp/prism-wipe-marker';

/** One step of the check. */
export interface LifecycleStep {
  readonly name: string;
  readonly ok: boolean;
  readonly ms: number;
  readonly detail: string;
}

/**
 * Formats the steps as a Markdown table for the job summary.
 *
 * @example
 * ```ts
 * formatLifecycleSummary([{ name: 'create', ok: true, ms: 1200, detail: 'prism-ci' }]);
 * ```
 */
export function formatLifecycleSummary(steps: readonly LifecycleStep[]): string {
  const ok = steps.every((s) => s.ok);
  const rows = steps.map(
    (s) =>
      `| ${s.name} | ${s.ok ? 'pass' : '**FAIL**'} | ${(s.ms / 1000).toFixed(1)} s | ${s.detail.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')} |`,
  );
  return [
    `### Emulator lifecycle (P1-36): ${ok ? 'pass' : 'FAIL'}`,
    '',
    '| Step | Result | Time | Detail |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'system-image': { type: 'string' },
      name: { type: 'string', default: 'prism-ci-lifecycle' },
      device: { type: 'string' },
      summary: { type: 'string' },
      'boot-timeout': { type: 'string', default: '600000' },
    },
  });
  const systemImage = values['system-image'];
  if (systemImage === undefined) throw new Error('--system-image is required');
  const name = values.name;
  const bootTimeout = Number(values['boot-timeout']);
  const emulators = new Emulators();
  const adb = emulators.tools?.adb ?? 'adb';
  const steps: LifecycleStep[] = [];

  const step = async (label: string, fn: () => Promise<string>): Promise<boolean> => {
    const start = Date.now();
    try {
      const detail = await fn();
      steps.push({ name: label, ok: true, ms: Date.now() - start, detail });
      console.log(`pass  ${label}: ${detail}`);
      return true;
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      steps.push({ name: label, ok: false, ms: Date.now() - start, detail });
      console.error(`FAIL  ${label}: ${detail}`);
      return false;
    }
  };
  const shell = async (serial: string, args: string[]) =>
    runTool(adb, ['-s', serial, 'shell', ...args], { timeoutMs: 30_000 });

  let emu: RunningEmulator | undefined;
  const plan: [string, () => Promise<string>][] = [
    [
      'create',
      async () => {
        const avd = await emulators.create({
          name,
          systemImage,
          force: true,
          ...(values.device === undefined ? {} : { device: values.device }),
        });
        if (!emulators.listAvds().some((a) => a.name === name)) throw new Error('not listed');
        return `${avd.name}: API ${String(avd.apiLevel)}, ${avd.abi ?? '?'} (${avd.path})`;
      },
    ],
    [
      'boot (headless, cold)',
      async () => {
        emu = await emulators.boot(name, { quickBoot: false, timeoutMs: bootTimeout });
        const listed = (await emulators.list()).find((a) => a.name === name)?.running?.serial;
        if (listed !== emu.serial) throw new Error(`list() shows ${String(listed)}`);
        return `${emu.serial}, sys.boot_completed=1`;
      },
    ],
    [
      'write marker',
      async () => {
        const r = await shell(emu?.serial ?? '', ['touch', WIPE_MARKER]);
        if (r.code !== 0) throw new Error(`touch failed: ${r.stderr || r.stdout}`);
        const check = await shell(emu?.serial ?? '', ['ls', WIPE_MARKER]);
        if (check.code !== 0) throw new Error('marker not there after touch');
        return WIPE_MARKER;
      },
    ],
    [
      'shutdown',
      async () => {
        if (!(await emulators.shutdown(emu?.serial ?? name, { timeoutMs: 120_000 }))) {
          throw new Error('was not running');
        }
        if ((await emulators.running()).some((r) => r.name === name))
          throw new Error('still listed');
        return 'adb no longer lists it and the process exited';
      },
    ],
    [
      'wipe',
      async () => {
        const removed = await emulators.wipe(name);
        if (removed.length === 0) throw new Error('nothing to remove');
        return `removed ${removed.map((p) => p.split(/[\\/]/).pop()).join(', ')}`;
      },
    ],
    [
      'boot after wipe',
      async () => {
        emu = await emulators.boot(name, { quickBoot: false, timeoutMs: bootTimeout });
        return emu.serial;
      },
    ],
    [
      'marker gone',
      async () => {
        const check = await shell(emu?.serial ?? '', ['ls', WIPE_MARKER]);
        if (check.code === 0) throw new Error('the marker survived the wipe');
        return 'user data was reset';
      },
    ],
    [
      'shutdown again',
      async () => {
        await emulators.shutdown(emu?.serial ?? name, { timeoutMs: 120_000 });
        return 'stopped';
      },
    ],
    [
      'delete',
      async () => {
        await emulators.delete(name);
        if (emulators.listAvds().some((a) => a.name === name)) throw new Error('still listed');
        return 'gone';
      },
    ],
  ];

  for (const [label, fn] of plan) {
    if (!(await step(label, fn))) break;
  }
  if (!steps.every((s) => s.ok)) {
    // Leave nothing running on the runner.
    if (emu !== undefined) await emulators.shutdown(emu.serial).catch(() => undefined);
    process.exitCode = 1;
  }
  const summary = formatLifecycleSummary(steps);
  console.log(summary);
  if (values.summary !== undefined) appendFileSync(values.summary, summary);
}

// Run only when executed directly, not when imported by tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });
}
