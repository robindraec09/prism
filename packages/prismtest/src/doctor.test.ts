import { describe, expect, it } from 'vitest';

import {
  formatDoctorReport,
  runDoctor,
  satisfiesRange,
  type CommandResult,
  type DoctorCheck,
  type DoctorOptions,
} from './doctor.js';

const ok = (stdout: string, stderr = ''): CommandResult => ({ status: 0, stdout, stderr });
const ENOENT: CommandResult = { status: null, stdout: '', stderr: '', error: 'ENOENT' };

/**
 * A fake Linux machine with everything installed. `commands` maps
 * `"<command> <args>"` to its result; anything else is "not found".
 */
function machine(
  overrides: Partial<DoctorOptions> & { commands?: Record<string, CommandResult> } = {},
) {
  const calls: string[] = [];
  const commands: Record<string, CommandResult> = {
    '/sdk/platform-tools/adb version': ok('Android Debug Bridge version 1.0.41\nVersion 35.0.2\n'),
    '/sdk/platform-tools/adb devices': ok(
      'List of devices attached\nemulator-5554\tdevice\nR58M\tunauthorized\n\n',
    ),
    '/jdk/bin/java -version': ok('', 'openjdk version "17.0.9" 2023-10-17\n'),
    'pnpm --version': ok('9.15.9\n'),
    'npm --version': ok('10.9.0\n'),
    ...overrides.commands,
  };
  const options: DoctorOptions = {
    platform: 'linux',
    arch: 'x64',
    nodeVersion: '22.18.0',
    engines: '>=22.12.0',
    typeStripping: true,
    home: '/home/me',
    env: {
      PATH: '/usr/bin',
      ANDROID_HOME: '/sdk',
      JAVA_HOME: '/jdk',
      npm_config_user_agent: 'pnpm/9.15.9 npm/? node/v22.18.0 linux x64',
    },
    exists: (path) => path === '/sdk',
    isExecutable: (path) => path === '/usr/bin/google-chrome',
    run: (command, args) => {
      const key = [command, ...args].join(' ');
      calls.push(key);
      return commands[key] ?? ENOENT;
    },
    ...overrides,
  };
  return { options, calls };
}

const byId = (checks: readonly DoctorCheck[], id: string) => checks.find((c) => c.id === id);

describe('runDoctor', () => {
  it('reports a ready machine, with what it found', async () => {
    const { options, calls } = machine();
    const report = await runDoctor(options);
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => [c.id, c.status])).toEqual([
      ['node', 'ok'],
      ['typescript', 'ok'],
      ['chromium', 'ok'],
      ['android-sdk', 'ok'],
      ['adb', 'ok'],
      ['android-devices', 'ok'],
      ['java', 'ok'],
      ['xcode', 'skip'],
      ['package-manager', 'ok'],
    ]);
    expect(byId(report.checks, 'node')?.detail).toBe('v22.18.0 (needs >=22.12.0)');
    expect(byId(report.checks, 'chromium')?.detail).toBe('/usr/bin/google-chrome');
    expect(byId(report.checks, 'android-sdk')?.detail).toBe('/sdk (ANDROID_HOME)');
    expect(byId(report.checks, 'adb')?.detail).toBe(
      'Android Debug Bridge version 1.0.41 (/sdk/platform-tools/adb)',
    );
    expect(byId(report.checks, 'android-devices')?.detail).toBe(
      'emulator-5554 (device), R58M (unauthorized)',
    );
    expect(byId(report.checks, 'java')?.detail).toBe(
      'openjdk version "17.0.9" 2023-10-17 (/jdk/bin/java)',
    );
    expect(byId(report.checks, 'xcode')?.detail).toBe(
      'iOS testing needs macOS with Xcode; this machine runs linux.',
    );
    expect(byId(report.checks, 'package-manager')?.detail).toBe(
      'pnpm 9.15.9, npm 10.9.0 (running under pnpm)',
    );
    // Local commands only; never xcode tools off macOS.
    expect(calls).toEqual([
      '/sdk/platform-tools/adb version',
      '/sdk/platform-tools/adb devices',
      '/jdk/bin/java -version',
      'pnpm --version',
      'npm --version',
    ]);
  });

  it('fails only for an unsupported Node.js by default; the rest are warnings with fixes', async () => {
    const { options, calls } = machine({
      nodeVersion: '20.11.1',
      typeStripping: false,
      env: { PATH: '/usr/bin' },
      exists: () => false,
      isExecutable: () => false,
      commands: { 'npm --version': ENOENT, 'pnpm --version': ENOENT },
    });
    const report = await runDoctor(options);
    expect(report.ok).toBe(false);
    const status = Object.fromEntries(report.checks.map((c) => [c.id, c.status]));
    expect(status).toEqual({
      node: 'fail',
      typescript: 'warn',
      chromium: 'warn',
      'android-sdk': 'warn',
      adb: 'warn',
      'android-devices': 'skip',
      java: 'warn',
      xcode: 'skip',
      'package-manager': 'warn',
    });
    expect(byId(report.checks, 'node')?.detail).toBe('v20.11.1 does not satisfy >=22.12.0.');
    expect(byId(report.checks, 'node')?.fix).toContain(
      'Install a Node.js version that matches >=22.12.0',
    );
    expect(byId(report.checks, 'chromium')?.fix).toContain('set PRISM_CHROMIUM_PATH');
    expect(byId(report.checks, 'android-sdk')?.detail).toBe(
      'Neither ANDROID_HOME nor ANDROID_SDK_ROOT is set.',
    );
    expect(byId(report.checks, 'adb')?.detail).toBe('adb was not found on PATH.');
    expect(byId(report.checks, 'java')?.detail).toContain('java was not found on PATH.');
    for (const check of report.checks) {
      if (check.status !== 'ok' && check.id !== 'xcode') expect(check.fix).toBeDefined();
    }
    // adb devices is not run without adb.
    expect(calls).not.toContain('adb devices');
  });

  it('turns everything not ok in a required area into a failure', async () => {
    const { options } = machine({
      require: ['web', 'android', 'ios'],
      isExecutable: () => false,
      commands: { '/sdk/platform-tools/adb devices': ok('List of devices attached\n\n') },
    });
    const report = await runDoctor(options);
    expect(report.ok).toBe(false);
    expect(report.required).toEqual(['web', 'android', 'ios']);
    expect(byId(report.checks, 'chromium')?.status).toBe('fail');
    expect(byId(report.checks, 'android-devices')).toMatchObject({
      status: 'fail',
      detail: 'No device or emulator is connected.',
    });
    expect(byId(report.checks, 'xcode')).toMatchObject({
      status: 'fail',
      fix: 'Run iOS tests on a Mac.',
    });
    // Required areas that are ready stay ok.
    expect(byId(report.checks, 'adb')?.status).toBe('ok');
  });

  it('names a PRISM_CHROMIUM_PATH that is not executable', async () => {
    const { options } = machine({
      env: { PRISM_CHROMIUM_PATH: '/opt/chrome-missing' },
    });
    const check = byId((await runDoctor(options)).checks, 'chromium');
    expect(check).toMatchObject({
      status: 'warn',
      detail: 'PRISM_CHROMIUM_PATH is set to /opt/chrome-missing, which is not an executable file.',
    });
    const good = machine({
      env: { PRISM_CHROMIUM_PATH: '/usr/bin/google-chrome' },
    });
    expect(byId((await runDoctor(good.options)).checks, 'chromium')?.detail).toBe(
      '/usr/bin/google-chrome (from PRISM_CHROMIUM_PATH)',
    );
  });

  it('uses ANDROID_SDK_ROOT, reports a missing SDK directory and adb that fails', async () => {
    const { options } = machine({
      env: { ANDROID_HOME: '', ANDROID_SDK_ROOT: '/old-sdk' },
      commands: {
        '/old-sdk/platform-tools/adb version': { status: 1, stdout: '', stderr: 'bad CPU type\n' },
      },
    });
    const report = await runDoctor(options);
    expect(byId(report.checks, 'android-sdk')?.detail).toBe(
      'ANDROID_SDK_ROOT is set to /old-sdk, which does not exist.',
    );
    expect(byId(report.checks, 'adb')?.detail).toBe(
      '/old-sdk/platform-tools/adb could not be run (exit code 1: bad CPU type).',
    );
  });

  it('reports devices that are not ready, and an adb that times out', async () => {
    const notReady = machine({
      commands: {
        '/sdk/platform-tools/adb devices': ok('List of devices attached\nR58M\tunauthorized\n'),
      },
    });
    const devices = byId((await runDoctor(notReady.options)).checks, 'android-devices');
    expect(devices).toMatchObject({ status: 'warn', detail: 'None ready: R58M (unauthorized).' });
    expect(devices?.fix).toContain('"unauthorized"');
    const hung = machine({
      commands: {
        '/sdk/platform-tools/adb devices': { status: null, stdout: '', stderr: '', error: 'ETIMEDOUT' },
      },
    });
    expect(byId((await runDoctor(hung.options)).checks, 'android-devices')?.detail).toBe(
      'adb devices failed (no answer within 10 s).',
    );
  });

  it('uses Windows paths and executables on Windows', async () => {
    const { options, calls } = machine({
      platform: 'win32',
      env: { ANDROID_HOME: 'C:\\sdk', JAVA_HOME: 'C:\\jdk' },
      exists: () => true,
    });
    await runDoctor(options);
    expect(calls).toContain('C:\\sdk\\platform-tools\\adb.exe version');
    expect(calls).toContain('C:\\jdk\\bin\\java.exe -version');
  });

  it('reports Xcode on macOS as information, never as a failure unless required', async () => {
    const mac = machine({
      platform: 'darwin',
      commands: {
        'xcode-select -p': ok('/Applications/Xcode.app/Contents/Developer\n'),
        'xcodebuild -version': ok('Xcode 16.1\nBuild version 16B40\n'),
      },
    });
    expect(byId((await runDoctor(mac.options)).checks, 'xcode')).toMatchObject({
      status: 'ok',
      detail: 'Xcode 16.1 at /Applications/Xcode.app/Contents/Developer (iOS support is in development)',
    });
    const cltOnly = machine({
      platform: 'darwin',
      commands: { 'xcode-select -p': ok('/Library/Developer/CommandLineTools\n') },
    });
    const report = await runDoctor(cltOnly.options);
    expect(report.ok).toBe(true);
    expect(byId(report.checks, 'xcode')).toMatchObject({
      status: 'info',
      detail:
        'xcodebuild is not usable with /Library/Developer/CommandLineTools (only the Command Line Tools may be selected).',
    });
    const required = await runDoctor({ ...cltOnly.options, require: ['ios'] });
    expect(byId(required.checks, 'xcode')?.status).toBe('fail');
  });

  it('cannot check an engines range it does not understand, and says so', async () => {
    const { options } = machine({ engines: '^22' });
    expect(byId((await runDoctor(options)).checks, 'node')).toMatchObject({
      status: 'info',
      detail: 'v22.18.0; could not check it against "^22".',
    });
  });

  it('checks the real engines of prismtest by default', async () => {
    const { options } = machine({ nodeVersion: '22.11.0' });
    const { engines: _engines, ...rest } = options;
    expect(byId((await runDoctor(rest)).checks, 'node')?.detail).toBe(
      'v22.11.0 does not satisfy >=22.12.0.',
    );
  });
});

describe('formatDoctorReport', () => {
  it('prints a table with fixes and a summary', async () => {
    const { options } = machine({ isExecutable: () => false });
    const text = formatDoctorReport(await runDoctor(options));
    const lines = text.split('\n');
    expect(lines[0]).toBe('Prism doctor (linux x64, Node.js v22.18.0)');
    expect(lines[2]).toBe('Status  Check              Details');
    expect(lines[3]).toBe('ok      Node.js            v22.18.0 (needs >=22.12.0)');
    expect(text).toContain(
      'warn    Chromium           No Chrome, Chromium or Edge found (looked in',
    );
    expect(text).toContain(
      '\n                           Fix: Install Google Chrome or Chromium, or set PRISM_CHROMIUM_PATH',
    );
    expect(text).toMatch(
      /No failures, 1 warning\. Use --require web,android,ios to make an area mandatory\.\n$/,
    );
  });

  it('names the required areas and counts failures', async () => {
    const { options } = machine({ require: ['web'], isExecutable: () => false });
    const text = formatDoctorReport(await runDoctor(options));
    expect(text.split('\n')[1]).toBe('Required: web');
    expect(text).toMatch(/1 check failed\.\n$/);
  });

  it('says when everything is ready', async () => {
    const { options } = machine({ platform: 'darwin', commands: {
      'xcode-select -p': ok('/X\n'),
      'xcodebuild -version': ok('Xcode 16.1\n'),
    } });
    // On darwin the Chromium candidates differ; make one executable.
    const text = formatDoctorReport(
      await runDoctor({ ...options, isExecutable: (p) => p.endsWith('Google Chrome') }),
    );
    expect(text).toMatch(/Everything checked is ready\.\n$/);
  });
});

describe('satisfiesRange', () => {
  it.each([
    ['22.12.0', '>=22.12.0', true],
    ['v22.11.9', '>=22.12.0', false],
    ['23.0.0', '>22', true],
    ['22.0.0', '>22', false],
    ['20.1.0', '<21 || >=22.12', true],
    ['21.5.0', '<21 || >=22.12', false],
    ['22.12.0', '>=22.12.0 <23', true],
    ['23.1.0', '>=22.12.0 <23', false],
    ['22.12.0', '22.12.0', true],
    ['22.12.1', '=22.12.0', false],
    ['22.12.0', '<=22.12', true],
    ['22.12.0', '^22', undefined],
    ['22.12.0', '22.x', undefined],
    ['22.12.0', '', undefined],
    ['nightly', '>=22', undefined],
  ] as const)('%s in %s is %s', (version, range, expected) => {
    expect(satisfiesRange(version, range)).toBe(expected);
  });
});
