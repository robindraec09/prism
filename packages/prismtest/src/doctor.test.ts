import { androidSdkRoot, parseAccelCheck } from '@prismtest/android';
import { describe, expect, it } from 'vitest';

import {
  checkAcceleration,
  checkAdb,
  checkAndroidSdk,
  checkEmulator,
  checkSystemImages,
  checkChromium,
  checkDevices,
  checkJava,
  checkNode,
  checkXcode,
  formatDoctorReport,
  runChecks,
  type CommandResult,
  type DoctorEnv,
} from './doctor.js';

type Commands = Record<string, CommandResult>;

const notFound: CommandResult = { code: null, stdout: '', stderr: '', error: 'not found' };

/** A machine: commands keyed by "program arg…", existing paths, and what discovery finds. */
function fakeEnv(over: {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  nodeVersion?: string;
  commands?: Commands;
  dirs?: string[];
  executables?: string[];
  chromium?: { path?: string; source?: string };
  adbPath?: string;
  arch?: string;
  emulatorPath?: string;
  systemImages?: { package: string; abi: string }[];
  readWrite?: string[];
}): DoctorEnv & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    platform: over.platform ?? 'linux',
    env: over.env ?? {},
    nodeVersion: over.nodeVersion ?? '22.12.0',
    nodeRange: '>=22.12.0',
    run: (command, args) => {
      const key = [command, ...args].join(' ');
      calls.push(key);
      return Promise.resolve(over.commands?.[key] ?? notFound);
    },
    isDirectory: (path) => (over.dirs ?? []).includes(path),
    isExecutable: (path) => (over.executables ?? []).includes(path),
    findChromium: () => over.chromium ?? {},
    androidSdk: () => androidSdkRoot(over.env ?? {}),
    adbPath: () => over.adbPath ?? 'adb',
    parseDevices: (output) =>
      output
        .split('\n')
        .slice(1)
        .filter((l) => l.trim() !== '')
        .map((l) => {
          const [serial = '', state = '', ...rest] = l.trim().split(/\s+/);
          return {
            serial,
            state,
            props: Object.fromEntries(rest.map((kv) => kv.split(':') as [string, string])),
          };
        }),
    arch: over.arch ?? 'x64',
    emulatorPath: () => over.emulatorPath,
    systemImages: () => over.systemImages ?? [],
    hostAbis: () => ((over.arch ?? 'x64') === 'arm64' ? ['arm64-v8a'] : ['x86_64', 'x86']),
    parseAccelCheck,
    canReadWrite: (path) => (over.readWrite ?? []).includes(path),
  };
}

const ok = (stdout: string, stderr = ''): CommandResult => ({ code: 0, stdout, stderr });

describe('checkNode', () => {
  it('passes at or above the engines floor and fails below it', () => {
    expect(checkNode({ nodeVersion: '22.12.0', nodeRange: '>=22.12.0' })).toEqual({
      group: 'node',
      name: 'Node.js',
      status: 'ok',
      detail: '22.12.0 (prismtest needs >=22.12.0)',
    });
    expect(checkNode({ nodeVersion: '24.1.0', nodeRange: '>=22.12.0' }).status).toBe('ok');
    expect(checkNode({ nodeVersion: '22.11.9', nodeRange: '>=22.12.0' })).toMatchObject({
      status: 'fail',
      detail: '22.11.9 is too old: prismtest needs >=22.12.0',
      fix: expect.stringContaining('Install Node.js 22.12.0 or newer'),
    });
    expect(checkNode({ nodeVersion: '20.18.0', nodeRange: '>=22.12.0' }).status).toBe('fail');
  });
});

describe('checkChromium', () => {
  it('shows a browser found in a standard location', () => {
    const env = fakeEnv({ chromium: { path: '/usr/bin/google-chrome', source: 'system' } });
    expect(checkChromium(env)).toEqual({
      group: 'web',
      name: 'Chrome/Chromium',
      status: 'ok',
      detail: '/usr/bin/google-chrome',
    });
  });

  it('fails with a fix when no browser is found', () => {
    expect(checkChromium(fakeEnv({}))).toMatchObject({
      status: 'fail',
      fix: expect.stringContaining('set PRISM_CHROMIUM_PATH'),
    });
  });

  it('never prints the value of PRISM_CHROMIUM_PATH', () => {
    const secretish = '/home/ada/secret-project/chrome';
    const good = fakeEnv({
      chromium: { path: secretish, source: 'env' },
      executables: [secretish],
    });
    const bad = fakeEnv({ chromium: { path: secretish, source: 'env' } });
    expect(checkChromium(good).status).toBe('ok');
    expect(checkChromium(bad).status).toBe('fail');
    for (const r of [checkChromium(good), checkChromium(bad)]) {
      expect(JSON.stringify(r)).not.toContain('secret-project');
    }
  });
});

describe('checkJava', () => {
  it('uses java from PATH and reads the version from stderr', async () => {
    const env = fakeEnv({
      commands: {
        'java -version': ok('', 'openjdk version "17.0.12" 2024-07-16\nOpenJDK Runtime'),
      },
    });
    expect(await checkJava(env)).toEqual({
      group: 'android',
      name: 'Java',
      status: 'ok',
      detail: 'Java 17.0.12 (on PATH)',
    });
  });

  it('uses JAVA_HOME and shows its path', async () => {
    const env = fakeEnv({
      env: { JAVA_HOME: '/opt/jdk-21' },
      executables: ['/opt/jdk-21/bin/java'],
      commands: { '/opt/jdk-21/bin/java -version': ok('', 'openjdk version "21.0.5"') },
    });
    expect((await checkJava(env)).detail).toBe('Java 21.0.5 (JAVA_HOME=/opt/jdk-21)');
  });

  it('uses java.exe on Windows', async () => {
    const env = fakeEnv({
      platform: 'win32',
      env: { JAVA_HOME: 'C:\\jdk' },
      executables: ['C:\\jdk\\bin\\java.exe'],
      commands: { 'C:\\jdk\\bin\\java.exe -version': ok('', 'java version "17"') },
    });
    expect((await checkJava(env)).status).toBe('ok');
  });

  it('fails when JAVA_HOME has no java, and warns when Java is missing or older than 17', async () => {
    expect(await checkJava(fakeEnv({ env: { JAVA_HOME: '/nope' } }))).toMatchObject({
      status: 'fail',
      detail: 'JAVA_HOME is /nope, but it has no bin/java',
    });
    expect(await checkJava(fakeEnv({}))).toMatchObject({
      status: 'warn',
      detail: 'java not found on PATH and JAVA_HOME is not set',
      fix: expect.stringContaining('JDK 17'),
    });
    expect((await checkJava(fakeEnv({}), true)).status).toBe('fail');
    const old = fakeEnv({ commands: { 'java -version': ok('', 'java version "1.8.0_292"') } });
    expect(await checkJava(old)).toMatchObject({
      status: 'warn',
      detail: 'Java 1.8.0_292 (on PATH) is older than 17',
    });
  });
});

describe('checkAndroidSdk', () => {
  it('reports ANDROID_HOME or ANDROID_SDK_ROOT', () => {
    const env = fakeEnv({ env: { ANDROID_HOME: '/sdk' }, dirs: ['/sdk'] });
    expect(checkAndroidSdk(env)).toEqual({
      group: 'android',
      name: 'Android SDK',
      status: 'ok',
      detail: 'ANDROID_HOME=/sdk',
    });
    const root = fakeEnv({ env: { ANDROID_SDK_ROOT: '/sdk2' }, dirs: ['/sdk2'] });
    expect(checkAndroidSdk(root).detail).toBe('ANDROID_SDK_ROOT=/sdk2');
    // An empty ANDROID_HOME counts as unset, exactly as resolveAdbPath treats it.
    const empty = fakeEnv({
      env: { ANDROID_HOME: '', ANDROID_SDK_ROOT: '/sdk2' },
      dirs: ['/sdk2'],
    });
    expect(checkAndroidSdk(empty).detail).toBe('ANDROID_SDK_ROOT=/sdk2');
    expect(checkAndroidSdk(fakeEnv({ env: { ANDROID_HOME: '' } })).status).toBe('warn');
  });

  it('warns when unset and fails when it points nowhere', () => {
    expect(checkAndroidSdk(fakeEnv({})).status).toBe('warn');
    expect(checkAndroidSdk(fakeEnv({ env: { ANDROID_HOME: '/gone' } }))).toMatchObject({
      status: 'fail',
      detail: 'ANDROID_HOME is /gone, but that directory does not exist',
    });
  });
});

describe('checkAdb and checkDevices', () => {
  const adbVersion = ok('Android Debug Bridge version 1.0.41\nVersion 35.0.2-12147458\n');

  it('runs adb version with the adb Prism would use', async () => {
    const env = fakeEnv({
      adbPath: '/sdk/platform-tools/adb',
      commands: { '/sdk/platform-tools/adb version': adbVersion },
    });
    expect(await checkAdb(env)).toEqual({
      group: 'android',
      name: 'adb',
      status: 'ok',
      detail: 'Android Debug Bridge version 1.0.41 (/sdk/platform-tools/adb)',
    });
    expect(await checkAdb(fakeEnv({}))).toMatchObject({
      status: 'fail',
      detail: 'adb on PATH could not run (not found)',
    });
  });

  it('lists ready devices and explains unauthorized and offline ones', async () => {
    const devices = (out: string) =>
      checkDevices(
        fakeEnv({ commands: { 'adb devices -l': ok(`List of devices attached\n${out}`) } }),
        true,
      );
    expect(
      await devices('emulator-5554 device product:sdk model:Pixel_7\nR58M unauthorized usb:1\n'),
    ).toEqual({
      group: 'android',
      name: 'Devices',
      status: 'ok',
      detail: '1 ready: emulator-5554 (Pixel_7); R58M is unauthorized',
    });
    expect(await devices('R58M unauthorized usb:1\n')).toMatchObject({
      status: 'warn',
      fix: expect.stringContaining('Allow USB debugging'),
    });
    expect(await devices('emulator-5556 offline\n')).toMatchObject({
      status: 'warn',
      fix: expect.stringContaining('restart the emulator'),
    });
    expect(await devices('')).toMatchObject({
      status: 'warn',
      detail: 'no device or emulator is connected',
    });
  });

  it('does not call adb devices when adb cannot run', async () => {
    const env = fakeEnv({});
    expect((await checkDevices(env, false)).detail).toBe('not checked, because adb cannot run');
    expect(env.calls).toEqual([]);
  });
});

describe('checkXcode', () => {
  it('reports the Xcode version and developer directory', async () => {
    const env = fakeEnv({
      platform: 'darwin',
      commands: {
        'xcode-select -p': ok('/Applications/Xcode.app/Contents/Developer\n'),
        'xcodebuild -version': ok('Xcode 16.1\nBuild version 16B40\n'),
      },
    });
    expect(await checkXcode(env)).toEqual({
      group: 'ios',
      name: 'Xcode',
      status: 'ok',
      detail: 'Xcode 16.1 (/Applications/Xcode.app/Contents/Developer)',
    });
  });

  it('explains Command Line Tools without Xcode, and no Xcode at all', async () => {
    const clt = fakeEnv({
      platform: 'darwin',
      commands: {
        'xcode-select -p': ok('/Library/Developer/CommandLineTools\n'),
        'xcodebuild -version': { code: 1, stdout: '', stderr: 'requires Xcode' },
      },
    });
    expect(await checkXcode(clt)).toMatchObject({
      status: 'fail',
      detail: 'only the Command Line Tools are selected (/Library/Developer/CommandLineTools)',
      fix: expect.stringContaining('sudo xcode-select -s'),
    });
    expect(await checkXcode(fakeEnv({ platform: 'darwin' }))).toMatchObject({
      status: 'fail',
      detail: 'Xcode not found (not found)',
    });
  });
});

describe('runChecks and formatDoctorReport', () => {
  it('fails a required ios group outside macOS instead of skipping it', async () => {
    for (const platform of ['linux', 'win32'] as const) {
      const env = fakeEnv({ platform, chromium: { path: '/c', source: 'system' } });
      const optional = await runChecks(env);
      expect(optional.some((r) => r.group === 'ios')).toBe(false);
      const required = await runChecks(env, { require: ['ios'] });
      expect(required.find((r) => r.group === 'ios')).toMatchObject({
        status: 'fail',
        detail: `iOS testing needs macOS, but this machine runs ${platform}`,
      });
      const report = formatDoctorReport(required, { require: ['ios'], platform });
      expect(report.exitCode).toBe(1);
      expect(report.text).toContain('iOS (required)\n  fail  macOS');
      expect(report.text).not.toContain('not checked on');
    }
  });

  const healthyLinux = () =>
    fakeEnv({
      nodeVersion: '22.20.0',
      env: { ANDROID_HOME: '/sdk', JAVA_HOME: '/jdk', API_TOKEN: 'tok3n-value', HOME: '/home/ada' },
      dirs: ['/sdk'],
      executables: ['/jdk/bin/java', '/sdk/emulator/emulator'],
      chromium: { path: '/usr/bin/chromium', source: 'system' },
      adbPath: '/sdk/platform-tools/adb',
      emulatorPath: '/sdk/emulator/emulator',
      systemImages: [{ package: 'system-images;android-34;google_apis;x86_64', abi: 'x86_64' }],
      commands: {
        '/sdk/emulator/emulator -version': ok('Android emulator version 35.2.10.0 (build_id 1)\n'),
        '/sdk/emulator/emulator -accel-check': ok(
          'accel:\n0\nKVM (version 12) is installed and usable.\naccel\n',
        ),
        '/jdk/bin/java -version': ok('', 'openjdk version "17.0.2"'),
        '/sdk/platform-tools/adb version': ok('Android Debug Bridge version 1.0.41\n'),
        '/sdk/platform-tools/adb devices -l': ok(
          'List of devices attached\nemulator-5554 device\n',
        ),
      },
    });

  it('runs node, web and android checks, and iOS only on macOS', async () => {
    const linux = await runChecks(healthyLinux());
    expect(linux.map((r) => `${r.group}/${r.name}/${r.status}`)).toEqual([
      'node/Node.js/ok',
      'web/Chrome/Chromium/ok',
      'android/Java/ok',
      'android/Android SDK/ok',
      'android/adb/ok',
      'android/Devices/ok',
      'android/Emulator/ok',
      'android/Acceleration/ok',
      'android/System images/ok',
    ]);
    const mac = await runChecks(fakeEnv({ platform: 'darwin' }));
    expect(mac.map((r) => r.name)).toContain('Xcode');
  });

  it('prints ok/warn/fail lines with fixes, and no environment values but the SDK and JDK paths', async () => {
    const results = await runChecks(healthyLinux());
    const { text, exitCode } = formatDoctorReport(results, { require: [], platform: 'linux' });
    expect(exitCode).toBe(0);
    expect(text).toContain(
      'Node.js\n  ok    Node.js          22.20.0 (prismtest needs >=22.12.0)\n',
    );
    expect(text).toContain('  ok    Android SDK      ANDROID_HOME=/sdk\n');
    expect(text).toContain('iOS\n  iOS testing needs macOS; not checked on linux.\n');
    expect(text).toContain(
      '  ok    Emulator         Android emulator 35.2.10.0 (/sdk/emulator/emulator)\n' +
        '  ok    Acceleration     KVM (version 12) is installed and usable.\n' +
        '  ok    System images    1 for this machine: android-34;google_apis;x86_64\n',
    );
    expect(text).toContain('9 ok, 0 warnings, 0 failures.');
    expect(text).not.toContain('tok3n-value');
    expect(text).not.toContain('/home/ada');
  });

  it('exits 1 only when a required check fails', async () => {
    const bare = await runChecks(fakeEnv({}));
    const optional = formatDoctorReport(bare, { require: [], platform: 'linux' });
    expect(optional.exitCode).toBe(0);
    expect(optional.text).toContain('  fail  Chrome/Chromium  no Chrome, Chromium or Edge found');
    expect(optional.text).toContain(
      '                         fix: Install Google Chrome or Chromium',
    );
    expect(optional.text).toContain(
      '1 ok, 6 warnings, 2 failures. Failures in web, android only matter if you test there; pass --require web --require android to make them fail this command.',
    );

    const required = formatDoctorReport(bare, { require: ['android'], platform: 'linux' });
    expect(required.exitCode).toBe(1);
    expect(required.text).toContain('Android (required)\n');
    expect(required.text).toContain('Required checks failed: adb.');

    const strictAndroid = await runChecks(fakeEnv({}), { require: ['android'] });
    expect(strictAndroid.find((r) => r.name === 'Java')?.status).toBe('fail');

    const oldNode = await runChecks(fakeEnv({ nodeVersion: '20.0.0' }));
    expect(formatDoctorReport(oldNode, { require: [], platform: 'linux' }).exitCode).toBe(1);
  });
});

describe('emulator checks (EMU-5)', () => {
  const sdkEnv = { ANDROID_HOME: '/sdk' };
  const emulator = '/sdk/emulator/emulator';
  const accel = (status: number, message: string) => ok(`accel:\n${status}\n${message}\naccel\n`);

  it('checkEmulator: not checked without an SDK, warns when missing or broken', async () => {
    expect(await checkEmulator(fakeEnv({ emulatorPath: emulator }))).toMatchObject({
      status: 'warn',
      detail: 'not checked, because ANDROID_HOME is not set',
    });
    expect(await checkEmulator(fakeEnv({ env: sdkEnv, emulatorPath: emulator }))).toMatchObject({
      status: 'warn',
      detail: `no emulator at ${emulator}`,
      fix: expect.stringContaining('sdkmanager "emulator"'),
    });
    const broken = fakeEnv({
      env: sdkEnv,
      emulatorPath: emulator,
      executables: [emulator],
      commands: { [`${emulator} -version`]: { code: 1, stdout: '', stderr: 'boom' } },
    });
    // Broken is a warning like missing: real and cloud devices don't need the emulator.
    expect(await checkEmulator(broken)).toMatchObject({
      status: 'warn',
      detail: `${emulator} could not run (exit code 1): boom`,
    });
    const noLib = fakeEnv({
      env: sdkEnv,
      emulatorPath: emulator,
      executables: [emulator],
      commands: {
        [`${emulator} -version`]: {
          code: 127,
          stdout: '',
          stderr:
            '/sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64: error while loading shared libraries: libpulse.so.0: cannot open shared object file: No such file or directory\n',
        },
      },
    });
    expect(await checkEmulator(noLib)).toMatchObject({
      status: 'warn',
      detail: expect.stringMatching(
        /could not run \(exit code 127\): .*libpulse\.so\.0: cannot open/,
      ),
      fix: expect.stringContaining('provides libpulse.so.0'),
    });
    const good = fakeEnv({
      env: sdkEnv,
      emulatorPath: emulator,
      executables: [emulator],
      commands: {
        [`${emulator} -version`]: ok(
          'INFO    | Android emulator version 35.2.10.0 (build_id 12414864) (CL:N/A)\n',
        ),
      },
    });
    expect(await checkEmulator(good)).toEqual({
      group: 'android',
      name: 'Emulator',
      status: 'ok',
      detail: `Android emulator 35.2.10.0 (${emulator})`,
    });
  });

  it('checkAcceleration reads emulator -accel-check on Linux, macOS and Windows', async () => {
    const cases = [
      ['linux', accel(0, 'KVM (version 12) is installed and usable.'), 'ok'],
      ['darwin', accel(0, 'Hypervisor.Framework OS X Version 14.2'), 'ok'],
      ['win32', accel(0, 'WHPX(10.0.22631) is installed and usable.'), 'ok'],
      [
        'linux',
        accel(8, '/dev/kvm is not found: VT disabled in BIOS or KVM kernel module not loaded'),
        'warn',
      ],
      ['darwin', accel(1, 'Hypervisor.Framework is not supported'), 'warn'],
      ['win32', accel(4, 'Please install Android Emulator hypervisor driver'), 'warn'],
    ] as const;
    for (const [platform, result, status] of cases) {
      const env = fakeEnv({
        platform,
        env: sdkEnv,
        emulatorPath: emulator,
        commands: { [`${emulator} -accel-check`]: { ...result, code: status === 'ok' ? 0 : 1 } },
      });
      const check = await checkAcceleration(env, true);
      expect(check.status).toBe(status);
      expect(check.detail).toBe(parseAccelCheck(result.stdout).message);
      if (status === 'warn') {
        expect(check.fix).toContain(
          {
            linux: '/dev/kvm',
            darwin: 'Hypervisor.framework',
            win32: 'Windows Hypervisor Platform',
          }[platform],
        );
      }
    }
  });

  it('checkAcceleration without the emulator: /dev/kvm on Linux, not checked elsewhere', async () => {
    expect(await checkAcceleration(fakeEnv({ readWrite: ['/dev/kvm'] }), false)).toMatchObject({
      status: 'ok',
      detail: '/dev/kvm is usable (checked without the emulator)',
    });
    expect(await checkAcceleration(fakeEnv({}), false)).toMatchObject({
      status: 'warn',
      detail: '/dev/kvm is missing, or this user cannot open it',
    });
    for (const platform of ['darwin', 'win32'] as const) {
      expect(await checkAcceleration(fakeEnv({ platform }), false)).toMatchObject({
        status: 'warn',
        detail: 'not checked without a working emulator',
      });
    }
    const unrunnable = fakeEnv({ env: sdkEnv, emulatorPath: emulator });
    expect(await checkAcceleration(unrunnable, true)).toMatchObject({
      status: 'warn',
      detail: 'emulator -accel-check could not run (not found)',
    });
  });

  it('checkSystemImages lists images for this CPU and suggests one when none fits', () => {
    expect(checkSystemImages(fakeEnv({}))).toMatchObject({ status: 'warn' });
    expect(checkSystemImages(fakeEnv({ env: sdkEnv }))).toMatchObject({
      status: 'warn',
      detail: 'none installed, so no emulator can be created',
      fix: 'Install one: sdkmanager "system-images;android-34;google_apis;x86_64". Only needed for emulators.',
    });
    const images = [
      { package: 'system-images;android-34;google_apis;x86_64', abi: 'x86_64' },
      { package: 'system-images;android-29;default;x86', abi: 'x86' },
      { package: 'system-images;android-35;google_apis;arm64-v8a', abi: 'arm64-v8a' },
    ];
    expect(checkSystemImages(fakeEnv({ env: sdkEnv, systemImages: images }))).toEqual({
      group: 'android',
      name: 'System images',
      status: 'ok',
      detail: '2 for this machine: android-34;google_apis;x86_64, android-29;default;x86',
    });
    expect(
      checkSystemImages(fakeEnv({ env: sdkEnv, arch: 'arm64', systemImages: images.slice(0, 2) })),
    ).toEqual({
      group: 'android',
      name: 'System images',
      status: 'warn',
      detail:
        '2 installed, none for this arm64 machine (needs arm64-v8a): android-34;google_apis;x86_64, android-29;default;x86',
      fix: 'Install one for this CPU: sdkmanager "system-images;android-34;google_apis;arm64-v8a"',
    });
    const many = Array.from({ length: 6 }, (_, i) => ({
      package: `system-images;android-${30 + i};default;x86_64`,
      abi: 'x86_64',
    }));
    expect(checkSystemImages(fakeEnv({ env: sdkEnv, systemImages: many })).detail).toBe(
      '6 for this machine: android-30;default;x86_64, android-31;default;x86_64, android-32;default;x86_64, android-33;default;x86_64 and 2 more',
    );
  });

  it('prints the emulator lines in the report, with fixes', async () => {
    const env = fakeEnv({
      env: sdkEnv,
      dirs: ['/sdk'],
      emulatorPath: emulator,
      executables: [emulator],
      commands: {
        [`${emulator} -version`]: ok('Android emulator version 35.2.10.0\n'),
        [`${emulator} -accel-check`]: {
          ...accel(8, '/dev/kvm is not found: VT disabled in BIOS or KVM kernel module not loaded'),
          code: 8,
        },
      },
    });
    const results = await runChecks(env);
    const { text, exitCode } = formatDoctorReport(results, { require: [], platform: 'linux' });
    expect(exitCode).toBe(0);
    expect(text).toContain(
      '  warn  Acceleration     /dev/kvm is not found: VT disabled in BIOS or KVM kernel module not loaded\n' +
        '                         fix: Turn on virtualization (VT-x or AMD-V)',
    );
    expect(text).toContain(
      '  warn  System images    none installed, so no emulator can be created\n',
    );
    // --require android fails on adb (needed for every device), not on the emulator: a team that
    // tests only on real or cloud devices passes with an unusable emulator.
    const required = formatDoctorReport(results, { require: ['android'], platform: 'linux' });
    expect(required.exitCode).toBe(1);
    expect(required.text).toContain('Required checks failed: adb.');
  });

  it('--require android passes with a broken emulator and no acceleration when adb works', async () => {
    const env = fakeEnv({
      env: sdkEnv,
      dirs: ['/sdk'],
      emulatorPath: emulator,
      executables: [emulator],
      commands: {
        [`${emulator} -version`]: { code: 127, stdout: '', stderr: 'libpulse.so.0: cannot open' },
      },
    });
    const results = await runChecks(env, { require: ['android'] });
    const android = results.filter((r) => r.group === 'android');
    expect(android.find((r) => r.name === 'Emulator')?.status).toBe('warn');
    expect(android.find((r) => r.name === 'Acceleration')?.status).not.toBe('fail');
    const failing = android.filter((r) => r.status === 'fail').map((r) => r.name);
    expect(failing).not.toContain('Emulator');
    expect(failing).not.toContain('Acceleration');
  });
});
