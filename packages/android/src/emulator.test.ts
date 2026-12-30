import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  avdHome,
  avdInfoFromConfig,
  cmdArgs,
  EmulatorError,
  Emulators,
  hostAbis,
  listSystemImages,
  parseAccelCheck,
  parseIni,
  resolveSdkTools,
  runTool,
} from './emulator.js';

const FAKE_SDK_SCRIPT = fileURLToPath(new URL('./fixtures/fake-sdk.mjs', import.meta.url));
const IMAGE = 'system-images;android-34;google_apis;x86_64';
const win = process.platform === 'win32';

/** A fake file system: `files` are files; every parent of a file is a directory. */
function fakeFs(files: string[]) {
  const norm = (p: string) => p.replace(/\\/g, '/');
  const all = files.map(norm);
  return {
    isFile: (p: string) => all.includes(norm(p)),
    listDirectory: (p: string) => {
      const prefix = `${norm(p).replace(/\/$/, '')}/`;
      return [
        ...new Set(
          all
            .filter((f) => f.startsWith(prefix) && f.slice(prefix.length).includes('/'))
            .map((f) => f.slice(prefix.length).split('/')[0] ?? ''),
        ),
      ];
    },
  };
}

describe('resolveSdkTools', () => {
  it('returns undefined without ANDROID_HOME or ANDROID_SDK_ROOT', () => {
    expect(resolveSdkTools({}, 'linux', fakeFs([]))).toBeUndefined();
  });

  it('finds the tools on Linux and macOS, preferring cmdline-tools/latest', () => {
    const fs = fakeFs([
      '/sdk/cmdline-tools/latest/bin/avdmanager',
      '/sdk/cmdline-tools/16.0/bin/avdmanager',
      '/sdk/tools/bin/avdmanager',
    ]);
    for (const platform of ['linux', 'darwin'] as const) {
      expect(resolveSdkTools({ ANDROID_HOME: '/sdk' }, platform, fs)).toEqual({
        sdkRoot: '/sdk',
        emulator: '/sdk/emulator/emulator',
        adb: '/sdk/platform-tools/adb',
        avdmanager: '/sdk/cmdline-tools/latest/bin/avdmanager',
      });
    }
  });

  it('falls back to the newest versioned cmdline-tools, then tools/bin', () => {
    const versioned = fakeFs([
      '/sdk/cmdline-tools/9.0/bin/avdmanager',
      '/sdk/cmdline-tools/16.0/bin/avdmanager',
      '/sdk/cmdline-tools/12.0/bin/avdmanager',
    ]);
    expect(resolveSdkTools({ ANDROID_SDK_ROOT: '/sdk' }, 'linux', versioned)?.avdmanager).toBe(
      '/sdk/cmdline-tools/16.0/bin/avdmanager',
    );
    const legacy = fakeFs(['/sdk/tools/bin/avdmanager']);
    expect(resolveSdkTools({ ANDROID_HOME: '/sdk' }, 'linux', legacy)?.avdmanager).toBe(
      '/sdk/tools/bin/avdmanager',
    );
    expect(
      resolveSdkTools({ ANDROID_HOME: '/sdk' }, 'linux', fakeFs([]))?.avdmanager,
    ).toBeUndefined();
  });

  it('uses .exe and .bat names on Windows', () => {
    const fs = fakeFs(['C:\\sdk\\cmdline-tools\\latest\\bin\\avdmanager.bat']);
    expect(resolveSdkTools({ ANDROID_HOME: 'C:\\sdk' }, 'win32', fs)).toEqual({
      sdkRoot: 'C:\\sdk',
      emulator: 'C:\\sdk\\emulator\\emulator.exe',
      adb: 'C:\\sdk\\platform-tools\\adb.exe',
      avdmanager: 'C:\\sdk\\cmdline-tools\\latest\\bin\\avdmanager.bat',
    });
  });
});

describe('avdHome', () => {
  it('follows ANDROID_AVD_HOME, ANDROID_USER_HOME, ANDROID_EMULATOR_HOME, then ~/.android/avd', () => {
    const all = {
      ANDROID_AVD_HOME: '/a',
      ANDROID_USER_HOME: '/u',
      ANDROID_EMULATOR_HOME: '/e',
    };
    expect(avdHome(all, 'linux', '/home/me')).toBe('/a');
    expect(avdHome({ ...all, ANDROID_AVD_HOME: '' }, 'linux', '/home/me')).toBe('/u/avd');
    expect(avdHome({ ANDROID_EMULATOR_HOME: '/e' }, 'linux', '/home/me')).toBe('/e/avd');
    expect(avdHome({}, 'darwin', '/Users/me')).toBe('/Users/me/.android/avd');
    expect(avdHome({}, 'win32', 'C:\\Users\\me')).toBe('C:\\Users\\me\\.android\\avd');
  });

  it('uses $XDG_CONFIG_HOME/.android/avd when only that one exists (not on Windows)', () => {
    const dirs =
      (...d: string[]) =>
      (p: string) =>
        d.includes(p);
    const env = { XDG_CONFIG_HOME: '/home/me/.config' };
    expect(avdHome(env, 'linux', '/home/me', dirs('/home/me/.config/.android/avd'))).toBe(
      '/home/me/.config/.android/avd',
    );
    expect(
      avdHome(
        env,
        'linux',
        '/home/me',
        dirs('/home/me/.config/.android/avd', '/home/me/.android/avd'),
      ),
    ).toBe('/home/me/.android/avd');
    expect(avdHome(env, 'linux', '/home/me', dirs())).toBe('/home/me/.android/avd');
    expect(avdHome({ XDG_CONFIG_HOME: 'C:\\x' }, 'win32', 'C:\\me', () => true)).toBe(
      'C:\\me\\.android\\avd',
    );
  });
});

describe('parseIni and avdInfoFromConfig', () => {
  it('reads key=value lines and skips comments', () => {
    expect(parseIni('# c\npath = /x/a.avd\r\n\nbad line\ntarget=android-34\n')).toEqual({
      path: '/x/a.avd',
      target: 'android-34',
    });
  });

  it('describes an AVD from config.ini, including Windows separators', () => {
    expect(
      avdInfoFromConfig(
        'p34',
        '/avd/p34.avd',
        'abi.type=x86_64\nhw.device.name=pixel_6\nimage.sysdir.1=system-images\\android-34\\google_apis\\x86_64\\\ntag.id=google_apis\n',
      ),
    ).toEqual({
      name: 'p34',
      path: '/avd/p34.avd',
      systemImage: IMAGE,
      apiLevel: 34,
      tag: 'google_apis',
      abi: 'x86_64',
      device: 'pixel_6',
    });
    expect(
      avdInfoFromConfig(
        'pre',
        '/avd/pre.avd',
        'image.sysdir.1=system-images/android-Baklava/google_apis/arm64-v8a/\n',
      ),
    ).toEqual({
      name: 'pre',
      path: '/avd/pre.avd',
      systemImage: 'system-images;android-Baklava;google_apis;arm64-v8a',
      tag: 'google_apis',
      abi: 'arm64-v8a',
    });
    expect(avdInfoFromConfig('empty', '/avd/empty.avd', '')).toEqual({
      name: 'empty',
      path: '/avd/empty.avd',
    });
  });
});

describe('listSystemImages and hostAbis', () => {
  it('lists image directories that hold system.img or package.xml', () => {
    const fs = fakeFs([
      '/sdk/system-images/android-34/google_apis/x86_64/system.img',
      '/sdk/system-images/android-29/default/x86/package.xml',
      '/sdk/system-images/android-30/default/x86_64/half-downloaded.zip',
    ]);
    expect(listSystemImages('/sdk', fs, 'linux')).toEqual([
      {
        package: 'system-images;android-29;default;x86',
        platform: 'android-29',
        apiLevel: 29,
        tag: 'default',
        abi: 'x86',
      },
      { package: IMAGE, platform: 'android-34', apiLevel: 34, tag: 'google_apis', abi: 'x86_64' },
    ]);
    expect(listSystemImages('/nothing', fakeFs([]), 'linux')).toEqual([]);
  });

  it('maps the host architecture to the ABIs it runs with acceleration', () => {
    expect(hostAbis('x64')).toEqual(['x86_64', 'x86']);
    expect(hostAbis('arm64')).toEqual(['arm64-v8a']);
    expect(hostAbis('ia32')).toEqual([]);
  });
});

describe('parseAccelCheck', () => {
  it('reads the status and message on Linux, macOS and Windows', () => {
    expect(
      parseAccelCheck('accel:\n0\nKVM (version 12) is installed and usable.\naccel\n'),
    ).toEqual({
      usable: true,
      status: 0,
      message: 'KVM (version 12) is installed and usable.',
    });
    expect(
      parseAccelCheck('accel:\r\n0\r\nHypervisor.Framework OS X Version 14.2\r\naccel\r\n'),
    ).toEqual({
      usable: true,
      status: 0,
      message: 'Hypervisor.Framework OS X Version 14.2',
    });
    expect(
      parseAccelCheck(
        'INFO    | Android emulator version 35.2\naccel:\n0\nWHPX(10.0.22631) is installed and usable.\naccel\n',
      ),
    ).toMatchObject({ usable: true, message: 'WHPX(10.0.22631) is installed and usable.' });
  });

  it('reports a non-zero status as unusable', () => {
    expect(
      parseAccelCheck(
        'accel:\n8\n/dev/kvm is not found: VT disabled in BIOS or KVM kernel module not loaded\naccel\n',
      ),
    ).toEqual({
      usable: false,
      status: 8,
      message: '/dev/kvm is not found: VT disabled in BIOS or KVM kernel module not loaded',
    });
    expect(parseAccelCheck('something else')).toEqual({ usable: false, message: 'something else' });
  });
});

describe('cmdArgs', () => {
  it('quotes every argument, so ; in a package name stays inside one argument', () => {
    expect(cmdArgs('C:\\sdk\\avdmanager.bat', ['create', 'avd', '-k', IMAGE])).toEqual([
      '/d',
      '/s',
      '/v:off',
      '/c',
      `""C:\\sdk\\avdmanager.bat" "create" "avd" "-k" "${IMAGE}""`,
    ]);
  });

  it('refuses arguments cmd.exe would still expand inside quotes', () => {
    expect(() => cmdArgs('a.bat', ['%PATH%'])).toThrow(EmulatorError);
    expect(() => cmdArgs('a.bat', ['x"y'])).toThrow(/contains " or %/);
  });
});

describe('Emulators argument checks', () => {
  it('fails with SDK_NOT_FOUND when no SDK is configured', async () => {
    const emulators = new Emulators({ env: {}, avdHome: join(tmpdir(), 'prism-no-such-avd-home') });
    expect(emulators.listAvds()).toEqual([]);
    await expect(emulators.create({ name: 'a', systemImage: IMAGE })).rejects.toMatchObject({
      code: 'SDK_NOT_FOUND',
    });
  });

  it('refuses names and packages that are not plain identifiers', async () => {
    const emulators = new Emulators({ env: { ANDROID_HOME: '/sdk' } });
    await expect(emulators.create({ name: 'a b', systemImage: IMAGE })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(emulators.create({ name: 'a', systemImage: 'android-34' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(emulators.boot('../etc')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('runTool', () => {
  it('reports a missing program instead of throwing', async () => {
    const result = await runTool(join(tmpdir(), 'prism-no-such-tool'), ['-version']);
    expect(result.error).toBe('not found');
  });
});

/**
 * A fake SDK on disk whose tools are wrappers around fixtures/fake-sdk.mjs: shell scripts on Linux
 * and macOS, at the real tool paths. On Windows `emulator.exe` and `adb.exe` cannot be faked, so
 * they are `.cmd` wrappers passed through the `tools` option; `avdmanager.bat` is at its real path,
 * so the `.bat` handling (cmd.exe and quoting) is what runs, as with the real SDK.
 */
function makeFakeSdk(root: string) {
  const sdk = join(root, 'sdk');
  const avd = join(root, 'avd');
  const state = join(root, 'state');
  for (const d of [sdk, avd, state]) mkdirSync(d, { recursive: true });
  mkdirSync(join(sdk, ...IMAGE.split(';')), { recursive: true });
  writeFileSync(join(sdk, ...IMAGE.split(';'), 'system.img'), '');
  const wrapper = (path: string, tool: string) => {
    mkdirSync(join(path, '..'), { recursive: true });
    if (win) {
      writeFileSync(path, `@"${process.execPath}" "${FAKE_SDK_SCRIPT}" ${tool} %*\r\n`);
    } else {
      writeFileSync(
        path,
        `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SDK_SCRIPT}" ${tool} "$@"\n`,
      );
      chmodSync(path, 0o755);
    }
    return path;
  };
  const avdmanager = wrapper(
    join(sdk, 'cmdline-tools', 'latest', 'bin', win ? 'avdmanager.bat' : 'avdmanager'),
    'avdmanager',
  );
  const emulator = wrapper(join(sdk, 'emulator', win ? 'emulator.cmd' : 'emulator'), 'emulator');
  const adb = wrapper(join(sdk, 'platform-tools', win ? 'adb.cmd' : 'adb'), 'adb');
  const calls = () =>
    readFileSync(join(state, 'calls.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { tool: string; args: string[]; stdin: string });
  const make = (extraEnv: Record<string, string> = {}) =>
    new Emulators({
      env: {
        ...process.env,
        ANDROID_HOME: sdk,
        ANDROID_SDK_ROOT: '',
        FAKE_SDK_STATE: state,
        ...extraEnv,
      },
      avdHome: avd,
      pollIntervalMs: 50,
      logDir: root,
      ...(win ? { tools: { emulator, adb } } : {}),
    });
  return { sdk, avd, state, avdmanager, calls, make };
}

describe('Emulators with fake SDK tools', () => {
  let root: string;
  let fake: ReturnType<typeof makeFakeSdk>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'prism-emu-'));
    fake = makeFakeSdk(root);
  });

  afterEach(async () => {
    // Stop anything a failed test left running, then remove the fake SDK.
    const emulators = fake.make();
    for (const r of await emulators.running().catch(() => [])) {
      await emulators.shutdown(r.serial, { timeoutMs: 5_000 }).catch(() => undefined);
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('resolves the real tool paths of the fake SDK', () => {
    const emulators = fake.make();
    expect(emulators.tools?.sdkRoot).toBe(fake.sdk);
    expect(emulators.tools?.avdmanager).toBe(fake.avdmanager);
  });

  it('creates an AVD with avdmanager, answering its prompt, and lists it', async () => {
    const emulators = fake.make();
    const avd = await emulators.create({ name: 'prism-34', systemImage: IMAGE, device: 'pixel_6' });
    expect(avd).toEqual({
      name: 'prism-34',
      path: join(fake.avd, 'prism-34.avd'),
      systemImage: IMAGE,
      apiLevel: 34,
      tag: 'google_apis',
      abi: 'x86_64',
      device: 'pixel_6',
    });
    const call = fake.calls().find((c) => c.tool === 'avdmanager');
    // One argument for the package, even through cmd.exe on Windows.
    expect(call?.args).toEqual(['create', 'avd', '-n', 'prism-34', '-k', IMAGE, '-d', 'pixel_6']);
    expect(call?.stdin).toBe('no\n');
    expect(emulators.listAvds().map((a) => a.name)).toEqual(['prism-34']);
    expect(await emulators.list()).toEqual([avd]);
  });

  it('refuses an existing name unless force is set, and a missing system image', async () => {
    const emulators = fake.make();
    await emulators.create({ name: 'a', systemImage: IMAGE });
    await expect(emulators.create({ name: 'a', systemImage: IMAGE })).rejects.toMatchObject({
      code: 'AVD_EXISTS',
    });
    await expect(
      emulators.create({ name: 'a', systemImage: IMAGE, force: true }),
    ).resolves.toMatchObject({
      name: 'a',
    });
    const missing = emulators.create({
      name: 'b',
      systemImage: 'system-images;android-29;default;x86',
    });
    await expect(missing).rejects.toMatchObject({
      code: 'SYSTEM_IMAGE_MISSING',
      fix: 'Install it with: sdkmanager "system-images;android-29;default;x86"',
    });
  });

  it('reports avdmanager output when it exits 0 but the AVD is not in the AVD home', async () => {
    const create = fake
      .make({ FAKE_AVDMANAGER_NOOP: '1' })
      .create({ name: 'ghost', systemImage: IMAGE });
    await expect(create).rejects.toMatchObject({
      code: 'TOOL_FAILED',
      fix: expect.stringContaining('ANDROID_AVD_HOME'),
    });
    await expect(create).rejects.toThrow(/no AVD "ghost" is in .*Loading local repository/s);
  });

  it('boots headless, waits for sys.boot_completed, reuses a running AVD, shuts down and wipes', async () => {
    const emulators = fake.make();
    await emulators.create({ name: 'prism-34', systemImage: IMAGE });
    await expect(emulators.boot('missing')).rejects.toMatchObject({ code: 'AVD_NOT_FOUND' });

    const emu = await emulators.boot('prism-34', { quickBoot: false, gpu: 'swiftshader_indirect' });
    expect(emu).toMatchObject({ name: 'prism-34', state: 'device' });
    expect(emu.serial).toMatch(/^emulator-\d+$/);
    expect(emu.serial).toBe(`emulator-${emu.port}`);
    const started = JSON.parse(
      readFileSync(join(fake.state, 'running', `${emu.serial}.json`), 'utf8'),
    ) as {
      args: string[];
    };
    expect(started.args).toEqual([
      '-avd',
      'prism-34',
      '-port',
      String(emu.port),
      '-no-boot-anim',
      '-no-window',
      '-no-audio',
      '-no-snapshot',
      '-gpu',
      'swiftshader_indirect',
    ]);
    // The fake answered getprop with "" until its boot time passed, so boot() polled.
    const getprops = fake.calls().filter((c) => c.args.includes('sys.boot_completed'));
    expect(getprops.length).toBeGreaterThan(1);
    expect(readFileSync(emu.logPath ?? '', 'utf8')).toContain('fake emulator prism-34');

    expect((await emulators.list())[0]?.running).toMatchObject({
      serial: emu.serial,
      name: 'prism-34',
    });
    // A second boot of the same AVD returns the running one.
    const again = await emulators.boot('prism-34');
    expect(again.serial).toBe(emu.serial);
    expect(fake.calls().filter((c) => c.tool === 'emulator')).toHaveLength(1);

    const userdata = join(fake.avd, 'prism-34.avd', 'userdata-qemu.img');
    expect(existsSync(userdata)).toBe(true);
    await expect(emulators.wipe('prism-34')).rejects.toMatchObject({ code: 'AVD_RUNNING' });
    await expect(emulators.delete('prism-34')).rejects.toMatchObject({ code: 'AVD_RUNNING' });

    expect(await emulators.shutdown('prism-34')).toBe(true);
    expect(await emulators.running()).toEqual([]);
    expect(await emulators.shutdown(emu.serial)).toBe(false);

    const removed = await emulators.wipe('prism-34');
    expect(removed.sort()).toEqual([join(fake.avd, 'prism-34.avd', 'snapshots'), userdata].sort());
    expect(existsSync(userdata)).toBe(false);
    expect(existsSync(join(fake.avd, 'prism-34.avd', 'config.ini'))).toBe(true);

    await emulators.delete('prism-34');
    expect(emulators.listAvds()).toEqual([]);
  });

  it('passes -wipe-data and keeps a window when asked', async () => {
    const emulators = fake.make();
    await emulators.create({ name: 'w', systemImage: IMAGE });
    const emu = await emulators.boot('w', {
      headless: false,
      wipeData: true,
      extraArgs: ['-verbose'],
    });
    const started = JSON.parse(
      readFileSync(join(fake.state, 'running', `${emu.serial}.json`), 'utf8'),
    ) as {
      args: string[];
    };
    expect(started.args).toEqual([
      '-avd',
      'w',
      '-port',
      String(emu.port),
      '-no-boot-anim',
      '-wipe-data',
      '-verbose',
    ]);
    await expect(emulators.boot('w', { wipeData: true })).rejects.toMatchObject({
      code: 'AVD_RUNNING',
    });
    await emulators.shutdown(emu.serial);
  });

  it('reports an emulator that exits before booting, with its log', async () => {
    const emulators = fake.make({ FAKE_EMULATOR_FAIL: '1' });
    await emulators.create({ name: 'broken', systemImage: IMAGE });
    const boot = emulators.boot('broken');
    await expect(boot).rejects.toMatchObject({ code: 'BOOT_FAILED' });
    await expect(boot).rejects.toThrow(/Missing emulator engine program/);
  });

  it('times out when sys.boot_completed never becomes 1, and stops the emulator', async () => {
    const emulators = fake.make({ FAKE_NEVER_BOOTS: '1' });
    await emulators.create({ name: 'slow', systemImage: IMAGE });
    await expect(emulators.boot('slow', { timeoutMs: 800 })).rejects.toMatchObject({
      code: 'BOOT_TIMEOUT',
    });
    // Killed by boot(); its entry disappears once the process is gone.
    await expect
      .poll(async () => (await emulators.running()).length, { timeout: 10_000, interval: 100 })
      .toBe(0);
  });

  it('on a boot timeout, stops what the emulator started too (its qemu) before rejecting', async () => {
    const emulators = fake.make({ FAKE_NEVER_BOOTS: '1', FAKE_EMULATOR_CHILD: '1' });
    await emulators.create({ name: 'slow', systemImage: IMAGE });
    await expect(emulators.boot('slow', { timeoutMs: 800 })).rejects.toMatchObject({
      code: 'BOOT_TIMEOUT',
    });
    const pidFile = join(fake.state, 'child.pid');
    expect(existsSync(pidFile)).toBe(true);
    const child = Number(readFileSync(pidFile, 'utf8'));
    const alive = () => {
      try {
        process.kill(child, 0);
        return true;
      } catch {
        return false;
      }
    };
    // Gone by the time boot() rejected: no wait here.
    const leftOver = alive();
    if (leftOver) process.kill(child, 'SIGKILL');
    expect(leftOver).toBe(false);
  });
});
