import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CHROMIUM_PATH_ENV,
  chromiumArgs,
  chromiumCandidates,
  findChromium,
  killWindowsBrowserTree,
  launchBrowserProcess,
  linuxLiveGroupMembers,
  listWindowsProcesses,
  parsePsGroupMembers,
  parseWindowsProcessList,
  posixGroupAlive,
  posixGroupAliveAsync,
  psLiveGroupMembers,
  psLiveGroupMembersAsync,
  waitUntilGone,
  windowsBrowserTree,
  windowsKillOutcome,
  type WindowsProcess,
} from './launcher.js';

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

describe('waitUntilGone', () => {
  /** A fake clock: sleeping advances it, so the bound is tested without waiting. */
  function fakeClock(): {
    now: () => number;
    sleep: (ms: number) => Promise<void>;
    sleeps: number[];
  } {
    let time = 1_000;
    const sleeps: number[] = [];
    return {
      now: () => time,
      sleep: (ms) => {
        sleeps.push(ms);
        time += ms;
        return Promise.resolve();
      },
      sleeps,
    };
  }

  it('returns at once, without sleeping, when the group is already empty', async () => {
    const clock = fakeClock();
    let probes = 0;
    const gone = await waitUntilGone(
      () => {
        probes++;
        return false;
      },
      { timeoutMs: 3_000, ...clock },
    );
    expect(gone).toBe(true);
    expect(probes).toBe(1);
    expect(clock.sleeps).toEqual([]);
  });

  it('polls with growing pauses until a group that empties late is gone', async () => {
    const clock = fakeClock();
    const emptiesAt = clock.now() + 120;
    const gone = await waitUntilGone(() => clock.now() < emptiesAt, {
      timeoutMs: 3_000,
      ...clock,
    });
    expect(gone).toBe(true);
    // 5, 10, 20, 40, then capped at 50: past 120 ms after the fifth pause.
    expect(clock.sleeps).toEqual([5, 10, 20, 40, 50]);
    expect(clock.now()).toBeLessThan(emptiesAt + 50);
  });

  it('gives up at the bound, never later, when the group never empties', async () => {
    const clock = fakeClock();
    const start = clock.now();
    const gone = await waitUntilGone(() => true, { timeoutMs: 2_000, ...clock });
    expect(gone).toBe(false);
    expect(clock.now() - start).toBe(2_000);
    expect(Math.max(...clock.sleeps)).toBe(50);
  });

  it('treats a probe that throws as alive, and still stops at the bound', async () => {
    const clock = fakeClock();
    const gone = await waitUntilGone(
      () => {
        throw new Error('EPERM');
      },
      { timeoutMs: 100, ...clock },
    );
    expect(gone).toBe(false);
  });

  it('keeps its bound when the wall clock jumps backwards (monotonic clock by default)', async () => {
    const realDateNow = Date.now;
    let jump = 0;
    // Every read of the wall clock is an hour earlier than the last.
    Date.now = () => realDateNow() - (jump += 3_600_000);
    const started = performance.now();
    try {
      expect(await waitUntilGone(() => true, { timeoutMs: 100 })).toBe(false);
    } finally {
      Date.now = realDateNow;
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('works with the real clock', async () => {
    let probes = 0;
    expect(await waitUntilGone(() => ++probes < 3, { timeoutMs: 1_000 })).toBe(true);
    expect(probes).toBe(3);
  });
});

describe('group member listing with ps (recorded output)', () => {
  // `ps -A -o pid= -o pgid= -o stat=` as printed by macOS (BSD ps): right-aligned columns,
  // BSD state flags (`Ss`, `S+`, `Z`, `R`, `U`, `E` while exiting).
  const macOs = [
    '    1     1 Ss',
    '  812   812 Ss',
    '  813   812 S',
    '  814   812 Z',
    '  815   812 Z+',
    '  816   812 UE',
    '  900   900 R+',
    ' 9812   812 S',
    '',
  ].join('\n');

  it('keeps the members of the group that are not zombies', () => {
    expect(parsePsGroupMembers(macOs, 812)).toEqual([812, 813, 816, 9812]);
  });

  it('matches the group exactly, not as a prefix or suffix', () => {
    expect(parsePsGroupMembers(macOs, 81)).toEqual([]);
    expect(parsePsGroupMembers(macOs, 9812)).toEqual([]);
  });

  it('returns none when only zombies are left (procps X counts as dead too)', () => {
    expect(parsePsGroupMembers('  814   812 Z\n  815   812 Z+\n  817   812 X\n', 812)).toEqual([]);
  });

  it('skips lines that do not parse', () => {
    expect(
      parsePsGroupMembers('  PID  PGID STAT\nnoise\n  812   812\n  813   812 S\n', 812),
    ).toEqual([813]);
  });

  it('asks ps for every process with headerless pid, pgid and stat columns', () => {
    const calls: (readonly string[])[] = [];
    const members = psLiveGroupMembers(812, (args) => {
      calls.push(args);
      return macOs;
    });
    expect(members).toEqual([812, 813, 816, 9812]);
    expect(calls).toEqual([['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat=']]);
  });

  it('returns undefined when ps fails', () => {
    expect(psLiveGroupMembers(812, () => undefined)).toBeUndefined();
  });
});

describe('posixGroupAlive (injected signal and listing)', () => {
  const esrch = (): never => {
    throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
  };
  const eperm = (): never => {
    throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  };
  const unreachable = (): never => {
    throw new Error('members must not be listed');
  };

  it('is false when the group is empty, without listing members', () => {
    expect(posixGroupAlive(812, { kill: esrch, liveMembers: unreachable })).toBe(false);
  });

  it('is true for a member it may not signal, without listing members', () => {
    expect(posixGroupAlive(812, { kill: eperm, liveMembers: unreachable })).toBe(true);
  });

  it('is false when the group exists but only zombies are left', () => {
    expect(posixGroupAlive(812, { kill: () => undefined, liveMembers: () => [] })).toBe(false);
  });

  it('is true while a live member is listed', () => {
    expect(posixGroupAlive(812, { kill: () => undefined, liveMembers: () => [813] })).toBe(true);
  });

  it('falls back to the signal answer when members cannot be listed', () => {
    expect(posixGroupAlive(812, { kill: () => undefined, liveMembers: () => undefined })).toBe(
      true,
    );
  });

  it('works on fake ps output end to end', () => {
    const liveMembers = (pgid: number): number[] | undefined =>
      psLiveGroupMembers(pgid, () => '  812   812 Z\n  813   812 Z\n');
    expect(posixGroupAlive(812, { kill: () => undefined, liveMembers })).toBe(false);
  });

  it('signals 0 by default and SIGKILL when asked, always to the whole group', () => {
    const sent: [number, 0 | 'SIGKILL'][] = [];
    const kill = (pid: number, signal: 0 | 'SIGKILL'): void => {
      sent.push([pid, signal]);
    };
    posixGroupAlive(812, { kill, liveMembers: () => [] });
    posixGroupAlive(812, { kill, liveMembers: () => [], signal: 'SIGKILL' });
    expect(sent).toEqual([
      [-812, 0],
      [-812, 'SIGKILL'],
    ]);
  });
});

describe('async probes (injected signal and listing)', () => {
  it('lists members from fake ps output without blocking', async () => {
    const calls: (readonly string[])[] = [];
    const members = await psLiveGroupMembersAsync(812, (args) => {
      calls.push(args);
      return Promise.resolve('  812   812 Ss\n  813   812 Z\n');
    });
    expect(members).toEqual([812]);
    expect(calls).toEqual([['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat=']]);
    expect(await psLiveGroupMembersAsync(812, () => Promise.resolve(undefined))).toBeUndefined();
  });

  it('answers like posixGroupAlive', async () => {
    const esrch = (): never => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    };
    const exists = (): void => undefined;
    expect(await posixGroupAliveAsync(812, { kill: esrch })).toBe(false);
    expect(await posixGroupAliveAsync(812, { kill: exists, liveMembers: async () => [] })).toBe(
      false,
    );
    expect(await posixGroupAliveAsync(812, { kill: exists, liveMembers: async () => [813] })).toBe(
      true,
    );
    expect(
      await posixGroupAliveAsync(812, { kill: exists, liveMembers: async () => undefined }),
    ).toBe(true);
  });

  it('lets waitUntilGone await an async probe, and treats a rejection as alive', async () => {
    let probes = 0;
    expect(await waitUntilGone(async () => ++probes < 3, { timeoutMs: 1_000 })).toBe(true);
    expect(probes).toBe(3);
    expect(
      await waitUntilGone(() => Promise.reject(new Error('ps failed')), { timeoutMs: 50 }),
    ).toBe(false);
  });
});

describe('Windows process table (recorded PowerShell output)', () => {
  it('parses the compact JSON array of pid, parent, creation time and command line', () => {
    const out =
      '\uFEFF[{"p":0,"pp":0,"t":0,"c":null},{"p":9400,"pp":6520,"t":1765700000000000,"c":"chrome.exe --user-data-dir=C:\\\\T\\\\prism-chromium-abc123"}]\r\n';
    expect(parseWindowsProcessList(out)).toEqual([
      { pid: 0, ppid: 0, createdUs: 0, commandLine: undefined },
      {
        pid: 9400,
        ppid: 6520,
        createdUs: 1765700000000000,
        commandLine: 'chrome.exe --user-data-dir=C:\\T\\prism-chromium-abc123',
      },
    ]);
  });

  it('accepts the single object ConvertTo-Json prints for one row, and skips rows without a PID', () => {
    expect(parseWindowsProcessList('{"p":4,"pp":0,"t":1,"c":"System"}')).toEqual([
      { pid: 4, ppid: 0, createdUs: 1, commandLine: 'System' },
    ]);
    expect(parseWindowsProcessList('[{"pp":1},{"p":5,"pp":4,"t":2,"c":"x"}]')).toEqual([
      { pid: 5, ppid: 4, createdUs: 2, commandLine: 'x' },
    ]);
  });

  it('returns undefined for output that is not that JSON', () => {
    expect(parseWindowsProcessList('')).toBeUndefined();
    expect(parseWindowsProcessList('Get-CimInstance : Access denied')).toBeUndefined();
    expect(parseWindowsProcessList('[1, 2]')).toBeUndefined();
  });

  it('runs Windows PowerShell by its full path, and returns undefined when it fails', async () => {
    const calls: [string, readonly string[]][] = [];
    const table = await listWindowsProcesses(
      (file, args) => {
        calls.push([file, args]);
        return Promise.resolve('[{"p":9400,"pp":1,"t":5,"c":"chrome.exe"}]');
      },
      { SystemRoot: 'D:\\Win' },
    );
    expect(table).toEqual([{ pid: 9400, ppid: 1, createdUs: 5, commandLine: 'chrome.exe' }]);
    expect(calls).toHaveLength(1);
    const [file, args] = calls[0] ?? ['', []];
    expect(file).toBe('D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(args.slice(0, 4)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
    expect(args[4]).toContain('Get-CimInstance -ClassName Win32_Process');
    expect(await listWindowsProcesses(() => Promise.resolve(undefined), {})).toBeUndefined();
  });
});

describe('windowsBrowserTree', () => {
  const dir = 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\prism-chromium-abc123';
  const row = (pid: number, ppid: number, createdUs: number, commandLine?: string) => ({
    pid,
    ppid,
    createdUs,
    commandLine,
  });

  it('finds the browser and its children by the profile folder, quoted or not, any case, short or long path', () => {
    const table: WindowsProcess[] = [
      row(1, 0, 0, 'C:\\Windows\\explorer.exe'),
      row(
        9400,
        6520,
        100,
        `"chrome.exe" --remote-debugging-pipe --user-data-dir=${dir} about:blank`,
      ),
      row(9412, 9400, 110, `chrome.exe --type=renderer "--user-data-dir=${dir}"`),
      row(
        9420,
        9400,
        120,
        'chrome.exe --type=gpu-process --user-data-dir=C:\\Users\\runneradmin\\AppData\\Local\\Temp\\PRISM-CHROMIUM-ABC123',
      ),
      row(9430, 9400, 130, `chrome.exe --type=crashpad-handler "--database=${dir}\\Crashpad"`),
      row(9500, 1, 140, 'chrome.exe --user-data-dir=C:\\T\\prism-chromium-abc1234'),
      row(9501, 1, 150, 'chrome.exe --user-data-dir=C:\\T\\xprism-chromium-abc123'),
    ];
    expect(windowsBrowserTree(table, dir)).toEqual([9400, 9412, 9420, 9430]);
    expect(windowsBrowserTree(table, `${dir}\\`)).toEqual([9400, 9412, 9420, 9430]);
  });

  it('finds orphans whose browser already exited (what taskkill /T cannot reach)', () => {
    // The browser (9400) is gone; its children still name it as parent, and name the profile.
    const table = [
      row(9412, 9400, 110, `chrome.exe --type=renderer --user-data-dir=${dir}`),
      row(9420, 9400, 120, `chrome.exe --type=utility --user-data-dir=${dir}`),
      row(77, 1, 5, 'svchost.exe'),
    ];
    expect(windowsBrowserTree(table, dir)).toEqual([9412, 9420]);
  });

  it('adds descendants that do not name the profile, through their parent, transitively', () => {
    const table = [
      row(9400, 6520, 100, `chrome.exe --user-data-dir=${dir}`),
      row(9600, 9400, 200, 'helper.exe'),
      row(9601, 9600, 210, 'grandchild.exe'),
      row(9602, 9601, 220, undefined),
    ];
    expect(windowsBrowserTree(table, dir)).toEqual([9400, 9600, 9601, 9602]);
  });

  it('does not take a process for a child when its parent PID was reused by one of ours', () => {
    // 4000 started (at 50) before the browser got PID 9400 (at 100): its parent was another
    // process that had 9400 before.
    const table = [
      row(9400, 6520, 100, `chrome.exe --user-data-dir=${dir}`),
      row(4000, 9400, 50, 'unrelated.exe'),
    ];
    expect(windowsBrowserTree(table, dir)).toEqual([9400]);
  });

  it('finds nothing for an empty folder name', () => {
    expect(windowsBrowserTree([row(1, 0, 0, 'x \\ y')], '')).toEqual([]);
  });
});

/**
 * A fake Windows process table: what listings show, what TerminateProcess does, and what
 * `process.kill(pid, 0)` says, all driven by the test.
 */
function fakeWindows(dir: string) {
  interface Proc extends WindowsProcess {
    alive: boolean;
    /** Pauses it survives after being terminated (teardown takes time); 0 while not dying. */
    dyingProbes: number;
    /** Never dies (a process we cannot end). */
    immortal?: boolean;
  }
  let time = 0;
  const procs = new Map<number, Proc>();
  const browser = { exited: false, killedByHandle: 0, exitAfterProbes: 0, terminating: false };
  const terminated: number[] = [];
  const listings: number[][] = [];
  let beforeList: ((n: number) => void) | undefined;
  let failListing = false;
  const add = (pid: number, ppid: number, commandLine: string, extra: Partial<Proc> = {}) => {
    procs.set(pid, {
      pid,
      ppid,
      createdUs: time++,
      commandLine,
      alive: true,
      dyingProbes: 0,
      ...extra,
    });
  };
  const step = () => {
    for (const p of procs.values()) {
      if (p.alive && p.dyingProbes > 0) {
        p.dyingProbes--;
        if (p.dyingProbes === 0) p.alive = false;
      }
    }
    if (browser.terminating && !browser.exited) {
      if (browser.exitAfterProbes > 0) browser.exitAfterProbes--;
      else browser.exited = true;
    }
  };
  const os = {
    procs,
    browser,
    terminated,
    listings,
    add,
    /** Runs before each listing (n counts from 1). */
    onList(fn: (n: number) => void) {
      beforeList = fn;
    },
    failListings() {
      failListing = true;
    },
    options(timeoutMs = 3_000) {
      return {
        browserPid: 9400,
        userDataDir: dir,
        timeoutMs,
        browserExited: () => browser.exited,
        killBrowser: () => {
          browser.killedByHandle++;
          browser.terminating = true;
          const p = procs.get(9400);
          if (p !== undefined && p.commandLine?.includes(dir) === true) p.dyingProbes ||= 1;
        },
        list: () => {
          beforeList?.(listings.length + 1);
          if (failListing) return Promise.resolve(undefined);
          const rows = [...procs.values()].filter((p) => p.alive);
          listings.push(rows.map((p) => p.pid));
          return Promise.resolve(
            rows.map(({ pid, ppid, createdUs, commandLine }) => ({
              pid,
              ppid,
              createdUs,
              commandLine,
            })),
          );
        },
        terminate: (pid: number) => {
          terminated.push(pid);
          const p = procs.get(pid);
          if (p !== undefined && p.alive && p.immortal !== true) p.dyingProbes ||= 1;
        },
        pidAlive: (pid: number) => procs.get(pid)?.alive ?? false,
        now: () => time,
        sleep: (ms: number) => {
          // Time passes, so the OS makes progress on what it is tearing down.
          time += ms;
          step();
          return Promise.resolve();
        },
      };
    },
  };
  return os;
}

describe('killWindowsBrowserTree (fake process table)', () => {
  const dir = 'C:\\Temp\\prism-chromium-abc123';
  const chrome = (type: string) => `chrome.exe --type=${type} --user-data-dir=${dir}`;

  it('ends the children of a browser that already exited, which taskkill /T cannot (exit 128/255)', async () => {
    // PR #61/#55 runs: Browser.close made Chrome exit (or start exiting) during the 2 s grace;
    // `taskkill /T /F /PID <browser>` then walks a tree that no longer hangs off the browser
    // and fails, and nothing waited for the orphans. Here the browser is gone before the kill.
    const os = fakeWindows(dir);
    os.browser.exited = true;
    os.add(9412, 9400, chrome('renderer'));
    os.add(9420, 9400, chrome('gpu-process'));
    os.add(9430, 9400, `chrome.exe --type=crashpad-handler "--database=${dir}\\Crashpad"`);
    os.add(77, 1, 'svchost.exe');
    const result = await killWindowsBrowserTree(os.options());
    expect(result).toEqual({ listed: true, remaining: [] });
    expect(os.terminated).toEqual([9412, 9420, 9430]);
    expect(os.browser.killedByHandle).toBe(0);
    // Resolved only after a listing showed none of them.
    expect(os.listings.at(-1)).toEqual([77]);
    expect(os.procs.get(77)?.alive).toBe(true);
  });

  it('ends a running browser through its handle and its children by PID, then confirms', async () => {
    const os = fakeWindows(dir);
    os.add(9400, 6520, `chrome.exe --user-data-dir=${dir}`);
    os.add(9412, 9400, chrome('renderer'));
    os.add(9413, 9400, chrome('renderer'));
    const result = await killWindowsBrowserTree(os.options());
    expect(result).toEqual({ listed: true, remaining: [] });
    expect(os.browser.killedByHandle).toBe(1);
    expect(os.browser.exited).toBe(true);
    expect(os.terminated).toEqual([9412, 9413]);
    expect(os.listings).toEqual([[9400, 9412, 9413], []]);
  });

  it('costs one listing when the browser exited cleanly and left nothing', async () => {
    const os = fakeWindows(dir);
    os.browser.exited = true;
    os.add(77, 1, 'svchost.exe');
    expect(await killWindowsBrowserTree(os.options())).toEqual({ listed: true, remaining: [] });
    expect(os.listings).toHaveLength(1);
    expect(os.terminated).toEqual([]);
  });

  it('catches a child started between the listing and the kill', async () => {
    const os = fakeWindows(dir);
    os.add(9400, 6520, `chrome.exe --user-data-dir=${dir}`);
    os.add(9412, 9400, chrome('renderer'));
    os.onList((n) => {
      // Started after the first listing was taken, before the kill reached its parent.
      if (n === 2 && !os.procs.has(9450)) os.add(9450, 9412, chrome('utility'));
    });
    expect(await killWindowsBrowserTree(os.options())).toEqual({ listed: true, remaining: [] });
    expect(os.terminated).toEqual([9412, 9450]);
    expect(os.listings).toEqual([[9400, 9412], [9450], []]);
  });

  it('is not fooled by a PID that Windows gave to another program, and never ends that program', async () => {
    const os = fakeWindows(dir);
    os.browser.exited = true;
    os.add(9412, 9400, chrome('renderer'));
    os.onList((n) => {
      if (n === 2) {
        // 9412 died and its PID now belongs to an unrelated process: process.kill(9412, 0)
        // says alive, the listing says it is not ours.
        os.procs.delete(9412);
        os.add(9412, 500, 'notepad.exe');
      }
    });
    const options = os.options();
    const result = await killWindowsBrowserTree({
      ...options,
      pidAlive: (pid) => (pid === 9412 ? true : options.pidAlive(pid)),
    });
    expect(result).toEqual({ listed: true, remaining: [] });
    expect(os.terminated).toEqual([9412]);
    expect(os.procs.get(9412)?.commandLine).toBe('notepad.exe');
    expect(os.procs.get(9412)?.alive).toBe(true);
  });

  it('resolves at the bound with what is left, instead of hanging', async () => {
    const os = fakeWindows(dir);
    os.browser.exited = true;
    os.add(9412, 9400, chrome('renderer'), { immortal: true });
    const options = os.options(3_000);
    const start = options.now();
    const result = await killWindowsBrowserTree(options);
    expect(result).toEqual({ listed: true, remaining: [9412] });
    expect(options.now() - start).toBeGreaterThanOrEqual(3_000);
    expect(options.now() - start).toBeLessThan(3_100);
    // One kill per listing that found it; the last listing only decides.
    expect(os.terminated).toEqual([9412]);
    expect(os.listings).toEqual([[9412], [9412]]);
  });

  it('kills and lists again even with a zero bound', async () => {
    const os = fakeWindows(dir);
    os.browser.exited = true;
    os.add(9412, 9400, chrome('renderer'));
    const result = await killWindowsBrowserTree(os.options(0));
    expect(os.terminated).toEqual([9412]);
    expect(os.listings).toHaveLength(2);
    expect(result.listed).toBe(true);
  });

  it('waits for the browser handle even when the listing no longer shows the browser', async () => {
    const os = fakeWindows(dir);
    // Not in the table, but Node has not seen it exit yet: still alive for our purposes.
    os.browser.exitAfterProbes = 3;
    expect(await killWindowsBrowserTree(os.options())).toEqual({ listed: true, remaining: [] });
    expect(os.browser.killedByHandle).toBe(1);
    expect(os.browser.exited).toBe(true);
  });

  it('reports the browser as left when its handle never signals exit', async () => {
    const os = fakeWindows(dir);
    os.browser.exitAfterProbes = Number.POSITIVE_INFINITY;
    expect(await killWindowsBrowserTree(os.options(100))).toEqual({
      listed: true,
      remaining: [9400],
    });
  });

  it('falls back to the browser alone, and says so, when the table cannot be read', async () => {
    const os = fakeWindows(dir);
    os.add(9400, 6520, `chrome.exe --user-data-dir=${dir}`);
    os.failListings();
    expect(await killWindowsBrowserTree(os.options())).toEqual({ listed: false, remaining: [] });
    expect(os.browser.killedByHandle).toBe(1);
    expect(os.browser.exited).toBe(true);
    expect(os.terminated).toEqual([]);
  });

  it('reports from the last listing when a later listing fails', async () => {
    const os = fakeWindows(dir);
    os.browser.exited = true;
    os.add(9412, 9400, chrome('renderer'), { immortal: true });
    os.onList((n) => {
      if (n === 2) os.failListings();
    });
    expect(await killWindowsBrowserTree(os.options(50))).toEqual({
      listed: true,
      remaining: [9412],
    });
  });
});

describe.runIf(process.platform === 'win32')('Windows teardown (real processes)', () => {
  // The failure of PR #55/#61 with stand-ins for Chrome: a "browser" that names its profile on
  // its command line, starts two children that name it too, and exits, so they are orphans.
  // Children are started detached so libuv's kill-on-close job does not take them down with
  // their parent; Chrome's children outlive a browser that exits the same way.
  const keepAlive = 'setInterval(() => {}, 1000)';
  const browserCode = `
    const { spawn } = require('node:child_process');
    const dirArg = process.argv[process.argv.length - 1];
    const pids = [0, 1].map(() => spawn(process.execPath, ['-e', ${JSON.stringify(keepAlive)}, '--', dirArg], {
      detached: true, stdio: 'ignore', windowsHide: true,
    }).pid);
    process.stdout.write(JSON.stringify(pids), () => process.exit(0));
  `;
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it('finds and ends the orphans of an exited browser, which taskkill /T cannot', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prism-chromium-'));
    let children: number[] = [];
    try {
      const browser = spawn(process.execPath, ['-e', browserCode, '--', `--user-data-dir=${dir}`], {
        stdio: ['ignore', 'pipe', 'inherit'],
        windowsHide: true,
      });
      let out = '';
      browser.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
      await new Promise((resolve) => browser.once('exit', resolve));
      children = JSON.parse(out) as number[];
      const browserPid = browser.pid ?? -1;
      expect(children.every(alive)).toBe(true);

      // What kill() used to do: taskkill walks the tree from the browser, which is gone. Only
      // while the browser's PID is free, so taskkill cannot end a program that reused it.
      const before = await listWindowsProcesses();
      expect(before?.some((row) => row.pid === browserPid)).toBe(false);
      const taskkill = spawnSync('taskkill', ['/PID', String(browserPid), '/T', '/F'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      console.log(
        `[launcher] taskkill /T /F on an exited browser: exit ${String(taskkill.status)}: ${(taskkill.stdout + taskkill.stderr).trim()}`,
      );
      expect(taskkill.status).not.toBe(0);
      expect(children.every(alive)).toBe(true);

      const table = await listWindowsProcesses();
      expect(table).toBeDefined();
      expect(windowsBrowserTree(table ?? [], dir).sort()).toEqual([...children].sort());

      const result = await killWindowsBrowserTree({
        browserPid,
        userDataDir: dir,
        browserExited: () => true,
        killBrowser: () => undefined,
        timeoutMs: 3_000,
      });
      expect(result).toEqual({ listed: true, remaining: [] });
      // Checked right away: it resolved only once the table showed none of them.
      expect(windowsBrowserTree((await listWindowsProcesses()) ?? [], dir)).toEqual([]);
    } finally {
      for (const pid of children) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Gone.
        }
      }
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('windowsKillOutcome', () => {
  it('is cleared only when the table was read and showed nothing left', () => {
    expect(windowsKillOutcome(9400, { listed: true, remaining: [] }, 12)).toEqual({
      cleared: true,
    });
    expect(windowsKillOutcome(9400, { listed: true, remaining: [9412, 9420] }, 3012.4)).toEqual({
      cleared: false,
      warning:
        'Browser 9400 did not shut down cleanly: browser processes were still alive 3012 ms after the kill (PIDs 9412, 9420).',
    });
    const unlisted = windowsKillOutcome(9400, { listed: false, remaining: [] }, 40);
    expect(unlisted.cleared).toBe(false);
    expect(unlisted.warning).toMatch(/could not be listed .*the browser process itself exited\.$/);
    expect(windowsKillOutcome(9400, { listed: false, remaining: [9400] }, 3001).warning).toMatch(
      /the browser process itself was still alive 3001 ms after the kill\.$/,
    );
  });
});

/** Kills a process group, ignoring ESRCH (already gone). */
function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    // ESRCH: already gone.
  }
}

/**
 * Starts `sh` as the leader of its own group with a `sleep` child, and resolves once the
 * shell's fork has returned (it prints "ready"), so the child is in the group. Rejects if the
 * shell fails to start or exits first.
 */
async function startGroup(): Promise<{
  leader: ChildProcess;
  pgid: number;
  exited: Promise<unknown>;
}> {
  const leader = spawn('sh', ['-c', 'sleep 30 >/dev/null & echo ready; wait'], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exited = new Promise((resolve) => leader.once('exit', resolve));
  try {
    await new Promise<void>((resolve, reject) => {
      let out = '';
      leader.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
        if (out.includes('ready')) resolve();
      });
      leader.once('error', reject);
      leader.once('exit', () => reject(new Error(`shell exited before it was ready: ${out}`)));
    });
  } catch (err) {
    leader.stdout?.destroy();
    if (leader.pid !== undefined) killGroup(leader.pid);
    throw err;
  }
  return { leader, pgid: leader.pid ?? -1, exited };
}

describe.skipIf(process.platform === 'win32')('process groups (POSIX)', () => {
  it('sees a live group, then not once it has been killed and reaped', async () => {
    // A shell that leads its own group and starts a child in it. It says "ready" once its fork
    // has returned, so the child is in the group: a SIGKILL sent while the shell is still
    // forking can miss the child on macOS (see posixGroupAlive), and this test sends only one.
    const { leader, pgid, exited } = await startGroup();
    try {
      expect(posixGroupAlive(pgid)).toBe(true);
      process.kill(-pgid, 'SIGKILL');
      await exited;
      // The orphaned sleep may stay a zombie (PID 1 in a container may not reap it); it does
      // not count as alive.
      expect(await waitUntilGone(() => posixGroupAlive(pgid), { timeoutMs: 3_000 })).toBe(true);
    } finally {
      leader.stdout?.destroy();
      // If an assertion failed before the kill, do not leave the group running.
      killGroup(pgid);
    }
  });

  describe('kill() of a launched process tree', () => {
    /** A stand-in "browser": ignores its flags and starts a child in its own group. */
    async function fakeBrowser(): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), 'prism-fake-browser-'));
      const path = join(dir, 'browser.sh');
      await writeFile(path, '#!/bin/sh\nsleep 30 &\nsleep 30\n', { mode: 0o755 });
      return path;
    }

    it('waits until the whole group is gone, then reports it cleared', async () => {
      const path = await fakeBrowser();
      try {
        const browser = await launchBrowserProcess({ executablePath: path, headless: true });
        const pgid = browser.pid ?? -1;
        expect(posixGroupAlive(pgid)).toBe(true);
        expect(await browser.kill(0)).toEqual({ cleared: true });
        // Checked at once: kill() returned only after the group emptied.
        expect(posixGroupAlive(pgid)).toBe(false);
        expect(existsSync(browser.userDataDir)).toBe(false);
      } finally {
        await rm(dirname(path), { recursive: true, force: true });
      }
    });

    it('resolves at the bound with a warning, instead of hanging, when the group is not gone', async () => {
      const path = await fakeBrowser();
      try {
        // A zero bound: the group cannot have emptied by the first probe, right after SIGKILL.
        const browser = await launchBrowserProcess({
          executablePath: path,
          headless: true,
          killWaitMs: 0,
        });
        const outcome = await browser.kill(0);
        expect(outcome.cleared).toBe(false);
        expect(outcome.warning).toMatch(
          new RegExp(`^Browser ${String(browser.pid)} did not shut down cleanly: .*still alive`),
        );
        // The profile is removed either way.
        expect(existsSync(browser.userDataDir)).toBe(false);
        await browser.exited;
      } finally {
        await rm(dirname(path), { recursive: true, force: true });
      }
    });
  });

  it('kills a browser that is still forking when the kill comes, every time', async () => {
    // The kill lands while the shell starts its children, the window in which one SIGKILL to
    // the group can miss a child (macOS). kill() re-kills the group on every probe, so the
    // group must clear each time, with no warning.
    // On Linux this cannot reproduce the race (the kernel makes an interrupted fork fail), so
    // there it only shows the re-kill is safe. On macOS it is a regression guard; that it
    // fails without the re-kill has not been demonstrated.
    const dir = await mkdtemp(join(tmpdir(), 'prism-forking-browser-'));
    const path = join(dir, 'browser.sh');
    await writeFile(path, '#!/bin/sh\nsleep 30 &\nsleep 30 &\nsleep 30 &\nwait\n', {
      mode: 0o755,
    });
    const pgids: number[] = [];
    try {
      for (let i = 0; i < 20; i++) {
        const browser = await launchBrowserProcess({ executablePath: path, headless: true });
        const pgid = browser.pid ?? -1;
        pgids.push(pgid);
        expect(await browser.kill(0)).toEqual({ cleared: true });
        expect(posixGroupAlive(pgid)).toBe(false);
      }
    } finally {
      // A failed iteration must not leave `sleep 30` groups behind.
      for (const pgid of pgids) killGroup(pgid);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('lists live members with ps on any POSIX system, blocking and not', async () => {
    const { leader, pgid } = await startGroup();
    try {
      for (const members of [psLiveGroupMembers(pgid), await psLiveGroupMembersAsync(pgid)]) {
        expect(members).toContain(pgid);
        // The shell and its sleep.
        expect(members).toHaveLength(2);
      }
      expect(await posixGroupAliveAsync(pgid)).toBe(true);
    } finally {
      leader.stdout?.destroy();
      killGroup(pgid);
    }
  });

  it.skipIf(process.platform !== 'linux')('lists live members from /proc', async () => {
    const leader = spawn('sh', ['-c', 'sleep 30 & wait'], { detached: true, stdio: 'ignore' });
    await new Promise((resolve) => leader.once('spawn', resolve));
    const pgid = leader.pid ?? -1;
    try {
      expect(linuxLiveGroupMembers(pgid)).toContain(pgid);
    } finally {
      killGroup(pgid);
    }
  });
});
