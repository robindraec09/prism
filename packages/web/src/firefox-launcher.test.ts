import { describe, expect, it } from 'vitest';

import {
  FIREFOX_ENV,
  FIREFOX_PATH_ENV,
  FIREFOX_PREFS,
  findFirefox,
  firefoxArgs,
  firefoxCandidates,
  userJs,
  waitForBidiAddress,
} from './firefox-launcher.js';
import type { SpawnedBrowser } from './launcher.js';

describe('firefoxCandidates', () => {
  it('lists the macOS app bundles, system-wide then per user', () => {
    const list = firefoxCandidates('darwin', {}, '/Users/ada');
    expect(list[0]).toBe('/Applications/Firefox.app/Contents/MacOS/firefox');
    expect(list).toContain('/Users/ada/Applications/Firefox.app/Contents/MacOS/firefox');
    expect(list).toContain('/Applications/Firefox Nightly.app/Contents/MacOS/firefox');
  });

  it('lists the Windows program folders, skipping unset roots', () => {
    const list = firefoxCandidates(
      'win32',
      { PROGRAMFILES: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local' },
      'C:\\Users\\ada',
    );
    expect(list[0]).toBe('C:\\Program Files\\Mozilla Firefox\\firefox.exe');
    expect(list).toContain('C:\\Users\\ada\\AppData\\Local\\Mozilla Firefox\\firefox.exe');
    expect(list.some((p) => p.startsWith('undefined'))).toBe(false);
  });

  it('searches PATH on Linux, then fixed locations, without duplicates', () => {
    const list = firefoxCandidates('linux', { PATH: '/usr/bin:/usr/local/bin:/usr/bin' }, '/h');
    expect(list.slice(0, 2)).toEqual(['/usr/bin/firefox', '/usr/local/bin/firefox']);
    expect(list).toContain('/usr/bin/firefox-esr');
    expect(list).toContain('/usr/lib/firefox/firefox');
    expect(new Set(list).size).toBe(list.length);
    expect(list.some((p) => p.startsWith('/snap/'))).toBe(false);
  });
});

describe('findFirefox', () => {
  const env = { PATH: '/usr/bin:/opt/bin' };

  it('prefers the option, then the environment variable, as given', () => {
    expect(findFirefox('/x/firefox', { env: { [FIREFOX_PATH_ENV]: '/y/firefox' } })).toEqual({
      path: '/x/firefox',
      source: 'option',
      searched: ['/x/firefox'],
    });
    expect(findFirefox(undefined, { env: { [FIREFOX_PATH_ENV]: '/y/firefox' } })).toEqual({
      path: '/y/firefox',
      source: 'env',
      searched: [`$${FIREFOX_PATH_ENV}=/y/firefox`],
    });
  });

  it('takes the first executable install location', () => {
    const found = findFirefox(undefined, {
      platform: 'linux',
      env,
      isExecutable: (p) => p === '/opt/bin/firefox',
      isSnap: () => false,
    });
    expect(found).toEqual({
      path: '/opt/bin/firefox',
      source: 'system',
      searched: ['/usr/bin/firefox', '/opt/bin/firefox'],
    });
  });

  it('skips the snap package on Linux and says why', () => {
    const found = findFirefox(undefined, {
      platform: 'linux',
      env,
      isExecutable: (p) => p === '/usr/bin/firefox' || p === '/usr/bin/firefox-esr',
      isSnap: (p) => p === '/usr/bin/firefox',
    });
    expect(found.path).toBe('/usr/bin/firefox-esr');
    expect(found.searched[0]).toBe(
      '/usr/bin/firefox (snap package, skipped: it cannot use a profile in /tmp)',
    );
  });

  it('reports every location checked when none is found', () => {
    const found = findFirefox(undefined, {
      platform: 'darwin',
      env: {},
      home: '/Users/ada',
      isExecutable: () => false,
    });
    expect(found.path).toBeUndefined();
    expect(found.source).toBeUndefined();
    expect(found.searched).toEqual(firefoxCandidates('darwin', {}, '/Users/ada'));
  });
});

describe('firefoxArgs', () => {
  it('opens WebDriver BiDi on a free port, in a new instance with the given profile', () => {
    expect(firefoxArgs({ profileDir: '/tmp/p', headless: true, platform: 'linux' })).toEqual([
      '--remote-debugging-port=0',
      '--profile',
      '/tmp/p',
      '--no-remote',
      '--new-instance',
      '--headless',
      'about:blank',
    ]);
  });

  it('waits for the browser on Windows and comes to the foreground on macOS when headed', () => {
    expect(firefoxArgs({ profileDir: 'C:\\p', headless: true, platform: 'win32' })).toContain(
      '--wait-for-browser',
    );
    const mac = firefoxArgs({
      profileDir: '/p',
      headless: false,
      platform: 'darwin',
      windowSize: { width: 800, height: 600 },
      extraArgs: ['--kiosk'],
    });
    expect(mac).toContain('--foreground');
    expect(mac).not.toContain('--headless');
    expect(mac.slice(-6)).toEqual(['--width', '800', '--height', '600', '--kiosk', 'about:blank']);
  });
});

describe('profile preferences', () => {
  it('writes user.js lines with JSON values, escaping strings', () => {
    expect(userJs({ a: 1, b: true, c: 'say "hi"\\' })).toBe(
      'user_pref("a", 1);\nuser_pref("b", true);\nuser_pref("c", "say \\"hi\\"\\\\");\n',
    );
  });

  it('turns off Firefox traffic of its own and keeps downloads in the profile', () => {
    expect(FIREFOX_PREFS).toMatchObject({
      'remote.active-protocols': 1,
      'toolkit.telemetry.enabled': false,
      'datareporting.healthreport.uploadEnabled': false,
      'app.update.disabledForTesting': true,
      'media.gmp-manager.updateEnabled': false,
      'browser.download.folderList': 2,
      'dom.disable_open_during_load': false,
    });
    expect(FIREFOX_ENV).toEqual({
      MOZ_CRASHREPORTER_DISABLE: '1',
      MOZ_REMOTE_SETTINGS_DEVTOOLS: '1',
    });
  });
});

/** A browser process whose stderr and exit the test drives. */
function fakeBrowser(tail = ''): SpawnedBrowser & {
  write(chunk: string): void;
  exit(): void;
} {
  const listeners = new Set<(chunk: string) => void>();
  let text = tail;
  let exit!: () => void;
  const exited = new Promise<void>((resolve) => (exit = resolve));
  return {
    pid: 4242,
    executablePath: '/usr/bin/firefox',
    userDataDir: '/tmp/prism-firefox-x',
    exited,
    stderrDone: exited,
    stderrTail: () => text,
    onStderr: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    exitStatus: () => undefined,
    kill: () => Promise.resolve({ cleared: true }),
    teardownReport: () => undefined,
    write(chunk) {
      text += chunk;
      for (const l of [...listeners]) l(chunk);
    },
    exit,
  };
}

describe('waitForBidiAddress', () => {
  it('reads the address from a line split across chunks', async () => {
    const browser = fakeBrowser('*** You are running in headless mode.\n');
    const address = waitForBidiAddress(browser, new AbortController().signal);
    browser.write('WebDriver BiDi listening on ws://127.0');
    browser.write('.0.1:41235\nRead port: 41235\n');
    await expect(address).resolves.toBe('ws://127.0.0.1:41235');
  });

  it('finds a line written before the wait started', async () => {
    const browser = fakeBrowser('WebDriver BiDi listening on ws://[::1]:9222/\n');
    await expect(waitForBidiAddress(browser, new AbortController().signal)).resolves.toBe(
      'ws://[::1]:9222',
    );
  });

  it('rejects when Firefox exits without the line, and on abort', async () => {
    const browser = fakeBrowser('Error: profile locked\n');
    const waiting = waitForBidiAddress(browser, new AbortController().signal);
    browser.exit();
    await expect(waiting).rejects.toThrow(
      'Firefox exited before it opened its WebDriver BiDi port',
    );

    const controller = new AbortController();
    const aborted = waitForBidiAddress(fakeBrowser(), controller.signal);
    controller.abort(new Error('timed out after 30000 ms'));
    await expect(aborted).rejects.toThrow('timed out after 30000 ms');
    await expect(waitForBidiAddress(fakeBrowser(), controller.signal)).rejects.toThrow(
      'timed out after 30000 ms',
    );
  });
});
