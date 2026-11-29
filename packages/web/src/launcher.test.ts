import { describe, expect, it } from 'vitest';

import { CHROMIUM_PATH_ENV, chromiumArgs, chromiumCandidates, findChromium } from './launcher.js';

describe('findChromium', () => {
  const none = (): boolean => false;

  it('prefers the explicit path, even over the environment variable', () => {
    const found = findChromium('/opt/my/chrome', {
      env: { [CHROMIUM_PATH_ENV]: '/env/chrome' },
      isExecutable: none,
    });
    expect(found).toEqual({
      path: '/opt/my/chrome',
      source: 'option',
      searched: ['/opt/my/chrome'],
    });
  });

  it('uses PRISM_CHROMIUM_PATH next, without checking it exists (the launch error names it)', () => {
    const found = findChromium(undefined, {
      env: { [CHROMIUM_PATH_ENV]: '/env/chrome' },
      isExecutable: none,
    });
    expect(found.path).toBe('/env/chrome');
    expect(found.source).toBe('env');
  });

  it('ignores an empty explicit path or variable', () => {
    const found = findChromium('', {
      platform: 'linux',
      env: { [CHROMIUM_PATH_ENV]: '', PATH: '/usr/bin' },
      isExecutable: (p) => p === '/usr/bin/chromium',
    });
    expect(found).toMatchObject({ path: '/usr/bin/chromium', source: 'system' });
  });

  it('takes the first executable standard location and reports every place it looked', () => {
    const found = findChromium(undefined, {
      platform: 'linux',
      env: { PATH: '/usr/local/bin:/usr/bin' },
      isExecutable: (p) => p === '/usr/bin/google-chrome' || p === '/usr/bin/chromium',
    });
    expect(found.path).toBe('/usr/bin/google-chrome');
    expect(found.searched[0]).toBe('/usr/local/bin/google-chrome-stable');
  });

  it('returns no path, with the searched list, when nothing is installed', () => {
    const found = findChromium(undefined, {
      platform: 'darwin',
      env: {},
      home: '/Users/a',
      isExecutable: none,
    });
    expect(found.path).toBeUndefined();
    expect(found.source).toBeUndefined();
    expect(found.searched).toContain(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    );
  });
});

describe('chromiumCandidates', () => {
  it('lists Chrome, Chromium and Edge under the Windows program folders', () => {
    const list = chromiumCandidates(
      'win32',
      { PROGRAMFILES: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' },
      'C:\\Users\\a',
    );
    expect(list[0]).toBe('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    expect(list).toContain('C:\\Users\\a\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe');
    expect(list).toContain('C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe');
  });

  it('includes per-user applications on macOS', () => {
    expect(chromiumCandidates('darwin', {}, '/Users/a')).toContain(
      '/Users/a/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  });

  it('searches PATH, then fixed Linux locations, without duplicates', () => {
    const list = chromiumCandidates('linux', { PATH: '/usr/bin:/usr/bin' }, '/home/a');
    expect(list.filter((p) => p === '/usr/bin/chromium')).toHaveLength(1);
    expect(list.at(-1)).toBe('/snap/bin/chromium');
  });
});

describe('chromiumArgs', () => {
  it('speaks CDP over a pipe with a fresh profile and starts on about:blank', () => {
    const args = chromiumArgs({ userDataDir: '/tmp/p', headless: false, noSandbox: false });
    expect(args).toContain('--remote-debugging-pipe');
    expect(args).toContain('--user-data-dir=/tmp/p');
    expect(args).toContain('--no-first-run');
    expect(args.some((a) => a.startsWith('--remote-debugging-port'))).toBe(false);
    expect(args.some((a) => a.startsWith('--headless'))).toBe(false);
    expect(args.at(-1)).toBe('about:blank');
  });

  it('adds headless, sandbox, window size and extra flags (extras last)', () => {
    const args = chromiumArgs({
      userDataDir: '/tmp/p',
      headless: true,
      noSandbox: true,
      windowSize: { width: 800, height: 600 },
      extraArgs: ['--lang=de'],
    });
    expect(args).toContain('--headless=new');
    expect(args).toContain('--no-sandbox');
    expect(args).toContain('--window-size=800,600');
    expect(args.slice(-2)).toEqual(['--lang=de', 'about:blank']);
  });
});
