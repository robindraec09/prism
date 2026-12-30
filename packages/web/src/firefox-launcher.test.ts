import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import {
  FIREFOX_PATH_ENV,
  findFirefox,
  firefoxArgs,
  firefoxCandidates,
  firefoxPrefs,
  isSnapFirefox,
  userJs,
  watchBidiEndpoint,
} from './firefox-launcher.js';
import { spawnBrowserProcess } from './launcher.js';

describe('firefoxCandidates', () => {
  it('lists the macOS app bundles, system-wide then per user', () => {
    expect(firefoxCandidates('darwin', {}, '/Users/ada')).toEqual([
      '/Applications/Firefox.app/Contents/MacOS/firefox',
      '/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox',
      '/Applications/Firefox Nightly.app/Contents/MacOS/firefox',
      '/Users/ada/Applications/Firefox.app/Contents/MacOS/firefox',
      '/Users/ada/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox',
      '/Users/ada/Applications/Firefox Nightly.app/Contents/MacOS/firefox',
    ]);
  });

  it('lists Windows installs under Program Files (both) and the per-user folder', () => {
    const env = {
      PROGRAMFILES: 'C:\\Program Files',
      'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
      LOCALAPPDATA: 'C:\\Users\\ada\\AppData\\Local',
    };
    const list = firefoxCandidates('win32', env, 'C:\\Users\\ada');
    expect(list.slice(0, 3)).toEqual([
      'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
      'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe',
      'C:\\Users\\ada\\AppData\\Local\\Mozilla Firefox\\firefox.exe',
    ]);
    expect(list).toContain('C:\\Program Files\\Firefox Nightly\\firefox.exe');
    expect(firefoxCandidates('win32', { PROGRAMFILES: '' }, 'C:\\')).toEqual([]);
  });

  it('searches PATH on Linux first, then the usual install folders, the snap last', () => {
    const list = firefoxCandidates('linux', { PATH: '/usr/local/bin:/usr/bin' }, '/home/ada');
    expect(list).toEqual([
      '/usr/local/bin/firefox',
      '/usr/bin/firefox',
      '/usr/local/bin/firefox-esr',
      '/usr/bin/firefox-esr',
      '/usr/lib/firefox/firefox',
      '/usr/lib/firefox-esr/firefox-esr',
      '/usr/lib64/firefox/firefox',
      '/opt/firefox/firefox',
      '/snap/bin/firefox',
    ]);
  });
});

describe('findFirefox', () => {
  it('prefers the explicit path, then PRISM_FIREFOX_PATH, then the first executable candidate', () => {
    expect(findFirefox('/my/firefox', { env: { [FIREFOX_PATH_ENV]: '/env/firefox' } })).toEqual({
      path: '/my/firefox',
      source: 'option',
      searched: ['/my/firefox'],
    });
    expect(findFirefox(undefined, { env: { [FIREFOX_PATH_ENV]: '/env/firefox' } })).toEqual({
      path: '/env/firefox',
      source: 'env',
      searched: [`$${FIREFOX_PATH_ENV}=/env/firefox`],
    });
    const found = findFirefox(undefined, {
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      isExecutable: (path) => path === '/usr/lib/firefox/firefox',
    });
    expect(found).toMatchObject({ path: '/usr/lib/firefox/firefox', source: 'system' });
    expect(found.searched[0]).toBe('/usr/bin/firefox');
  });

  it('returns no path, with every location searched, when nothing is installed', () => {
    const none = findFirefox(undefined, {
      platform: 'darwin',
      env: {},
      home: '/Users/ada',
      isExecutable: () => false,
    });
    expect(none.path).toBeUndefined();
    expect(none.source).toBeUndefined();
    expect(none.searched).toHaveLength(6);
  });
});

describe('isSnapFirefox', () => {
  const fs = (real: string, head = ''): { realpath(): string; head(): string } => ({
    realpath: () => real,
    head: () => head,
  });

  it('knows a snap by its path, the link target, or the Ubuntu wrapper script', () => {
    expect(isSnapFirefox('/snap/bin/firefox', fs('/usr/bin/snap'))).toBe(true);
    expect(
      isSnapFirefox('/usr/bin/firefox', fs('/snap/firefox/5000/usr/lib/firefox/firefox')),
    ).toBe(true);
    expect(
      isSnapFirefox(
        '/usr/bin/firefox',
        fs('/usr/bin/firefox', '#!/bin/sh\nexec /snap/bin/firefox "$@"\n'),
      ),
    ).toBe(true);
    expect(isSnapFirefox('/usr/bin/firefox', fs('/usr/lib/firefox/firefox', '\x7fELF'))).toBe(
      false,
    );
    expect(
      isSnapFirefox('/usr/bin/firefox', {
        realpath: () => {
          throw new Error('ENOENT');
        },
        head: () => '',
      }),
    ).toBe(false);
  });
});

describe('firefoxArgs', () => {
  it('asks for WebDriver BiDi on a free port, the fresh profile and a new instance', () => {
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

  it('keeps the Windows launcher process alive, sizes a headed window and appends extras', () => {
    expect(
      firefoxArgs({
        profileDir: 'C:\\t\\p',
        headless: false,
        platform: 'win32',
        windowSize: { width: 800, height: 600 },
        extraArgs: ['--kiosk'],
      }),
    ).toEqual([
      '--remote-debugging-port=0',
      '--profile',
      'C:\\t\\p',
      '--no-remote',
      '--new-instance',
      '--wait-for-browser',
      '--width',
      '800',
      '--height',
      '600',
      '--kiosk',
      'about:blank',
    ]);
  });
});

describe('firefoxPrefs and userJs', () => {
  it('turns off background traffic and keeps downloads inside the profile', () => {
    const prefs = firefoxPrefs('/tmp/prism-firefox-1');
    expect(prefs['browser.download.dir']).toMatch(/prism-firefox-1.downloads$/);
    expect(prefs['browser.download.folderList']).toBe(2);
    expect(prefs['app.update.disabledForTesting']).toBe(true);
    expect(prefs['datareporting.policy.dataSubmissionEnabled']).toBe(false);
    expect(prefs['services.settings.server']).toMatch(/^data:/);
    expect(prefs['toolkit.telemetry.server']).toBe('');
    expect(prefs['media.gmp-gmpopenh264.enabled']).toBe(false);
  });

  it('writes one user_pref line per preference, values as JSON', () => {
    expect(userJs({ 'a.b': true, 'c.d': 3, 'e.f': 'say "hi"\\ C:\\path', 'g.h': false })).toBe(
      'user_pref("a.b", true);\n' +
        'user_pref("c.d", 3);\n' +
        'user_pref("e.f", "say \\"hi\\"\\\\ C:\\\\path");\n' +
        'user_pref("g.h", false);\n',
    );
  });
});

/** A child process with a stderr stream, enough for the watcher. */
function fakeChild(): EventEmitter & { stderr: PassThrough } {
  const child = new EventEmitter() as EventEmitter & { stderr: PassThrough };
  child.stderr = new PassThrough();
  return child;
}

describe('watchBidiEndpoint', () => {
  it('finds the endpoint line, even split across chunks and after other output', async () => {
    const child = fakeChild();
    const watcher = watchBidiEndpoint(child as never);
    const endpoint = watcher.endpoint();
    child.stderr.write('*** You are running in headless mode.\nWebDriver BiDi listen');
    child.stderr.write('ing on ws://127.0.0.1:41257\nRead port: 41257\n');
    expect(await endpoint).toBe('ws://127.0.0.1:41257');
    // Later callers get it at once.
    expect(await watcher.endpoint()).toBe('ws://127.0.0.1:41257');
    expect(child.stderr.listenerCount('data')).toBe(0);
  });

  it('rejects when Firefox exits or closes stderr before printing it', async () => {
    const exited = fakeChild();
    const first = watchBidiEndpoint(exited as never).endpoint();
    exited.emit('exit', 1, null);
    await expect(first).rejects.toThrow(/exited before its WebDriver BiDi server/);

    const closed = fakeChild();
    const watcher = watchBidiEndpoint(closed as never);
    closed.stderr.destroy();
    await expect(watcher.endpoint()).rejects.toThrow(/exited before/);
  });

  it('rejects on close() and when the signal aborts, without ending other waiters', async () => {
    const child = fakeChild();
    const watcher = watchBidiEndpoint(child as never);
    const controller = new AbortController();
    const aborted = watcher.endpoint(controller.signal);
    const other = watcher.endpoint();
    controller.abort(new Error('timed out after 30000 ms'));
    await expect(aborted).rejects.toThrow('timed out after 30000 ms');
    watcher.close();
    await expect(other).rejects.toThrow('the launch was given up');
    await expect(watcher.endpoint(controller.signal)).rejects.toThrow('the launch was given up');
  });
});

describe('spawnBrowserProcess with the Firefox channel', () => {
  // Node stands in for Firefox: it prints the endpoint line on stderr and keeps running.
  const fakeFirefox = (profileDir: string): string[] => [
    '-e',
    `require('fs').readFileSync(${JSON.stringify(join(profileDir, 'user.js'))}); console.error('WebDriver BiDi listening on ws://127.0.0.1:1'); setInterval(() => {}, 1000);`,
  ];

  it('prepares the profile before the start, reads the endpoint and removes the profile on kill', async () => {
    const root = mkdtempSync(join(tmpdir(), 'prism-root-'));
    try {
      const browser = await spawnBrowserProcess(
        {
          executablePath: process.execPath,
          profilePrefix: 'prism-firefox-',
          profileRoot: join(root, 'nested'),
          prepareProfile: async (dir) => {
            const { writeFile } = await import('node:fs/promises');
            await writeFile(join(dir, 'user.js'), userJs({ 'a.b': 1 }));
          },
          args: fakeFirefox,
          stdio: ['ignore', 'ignore', 'pipe'],
        },
        (child) => watchBidiEndpoint(child),
      );
      expect(browser.userDataDir.startsWith(join(root, 'nested'))).toBe(true);
      expect(readFileSync(join(browser.userDataDir, 'user.js'), 'utf8')).toBe(
        'user_pref("a.b", 1);\n',
      );
      expect(await browser.transport.endpoint(AbortSignal.timeout(10_000))).toBe(
        'ws://127.0.0.1:1',
      );
      expect(await browser.kill(0)).toEqual({ cleared: true });
      expect(existsSync(browser.userDataDir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('removes the profile and rejects when preparing it fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'prism-root-'));
    let made = '';
    try {
      await expect(
        spawnBrowserProcess(
          {
            executablePath: process.execPath,
            profilePrefix: 'prism-firefox-',
            profileRoot: root,
            prepareProfile: (dir) => {
              made = dir;
              return Promise.reject(new Error('disk full'));
            },
            args: fakeFirefox,
            stdio: ['ignore', 'ignore', 'pipe'],
          },
          (child) => watchBidiEndpoint(child),
        ),
      ).rejects.toThrow('disk full');
      expect(made).not.toBe('');
      expect(existsSync(made)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
