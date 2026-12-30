import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { CdpConnection } from './cdp/connection.js';
import {
  CHROMIUM_PATH_ENV,
  channelCandidates,
  chromiumArgs,
  chromiumCandidates,
  findChromium,
  killWindowsBrowserTree,
  launchBrowserProcess,
  linuxLiveGroupMembers,
  listWindowsProcesses,
  MAX_STALL_CREDIT_MS,
  parsePsGroupMembers,
  parseWindowsKillOutput,
  parseWindowsProcessList,
  parseWindowsTreeKillOutput,
  posixGroupAlive,
  posixGroupAliveAsync,
  psLiveGroupMembers,
  psLiveGroupMembersAsync,
  runCommandAsync,
  runWindowsProcessScript,
  runWindowsTreeKill,
  stallTolerantClock,
  waitUntilGone,
  WINDOWS_CLOCK_SLACK_MS,
  WINDOWS_FIRST_LIST_TIMEOUT_MS,
  WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS,
  WINDOWS_KILL_EXIT_CODE,
  WINDOWS_LIST_TIMEOUT_MS,
  WINDOWS_TREE_WALK_TIMEOUT_MS,
  windowsBrowserTree,
  windowsBrowserTreeRows,
  windowsCleanExitReport,
  windowsKillOutcome,
  windowsKillScript,
  windowsTeardownReport,
  windowsTreeKillScript,
  windowsTreeSelectionScript,
  windowsSnapshotOptOut,
  endWindowsBrowsersAtExit,
  WINDOWS_CLOCK_STEP_MS,
  WINDOWS_SNAPSHOT_ENV,
  type RunCommandAsync,
  type BrowserProcess,
  type WindowsKillReport,
  type WindowsKillTarget,
  type WindowsListing,
  type WindowsProcess,
  type WindowsTreeKillOptions,
  type WindowsTreeWalkRequest,
  type WindowsTreeWalkResult,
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

describe('findChromium with a channel (P1-14)', () => {
  const edgeOnLinux = '/usr/bin/microsoft-edge-stable';

  it('finds stable Edge on Linux, macOS and Windows', () => {
    expect(
      findChromium(
        { channel: 'msedge' },
        {
          platform: 'linux',
          env: { PATH: '/usr/local/bin:/usr/bin' },
          isExecutable: (p) => p === edgeOnLinux || p === '/usr/bin/google-chrome',
        },
      ),
    ).toEqual({
      path: edgeOnLinux,
      source: 'system',
      channel: 'msedge',
      searched: [
        '/usr/local/bin/microsoft-edge-stable',
        edgeOnLinux,
        '/usr/local/bin/microsoft-edge',
        '/usr/bin/microsoft-edge',
        '/opt/microsoft/msedge/msedge',
      ],
    });
    const mac = '/Users/a/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
    expect(
      findChromium(
        { channel: 'msedge' },
        { platform: 'darwin', env: {}, home: '/Users/a', isExecutable: (p) => p === mac },
      ).path,
    ).toBe(mac);
    // GitHub's Windows image and a default install put Edge under Program Files (x86).
    const win = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
    expect(
      findChromium(
        { channel: 'msedge' },
        {
          platform: 'win32',
          env: {
            PROGRAMFILES: 'C:\\Program Files',
            'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
          },
          isExecutable: (p) => p === win,
        },
      ).path,
    ).toBe(win);
  });

  it('never falls back to another browser, nor to PRISM_CHROMIUM_PATH', () => {
    const found = findChromium(
      { channel: 'msedge' },
      {
        platform: 'linux',
        env: { PATH: '/usr/bin', [CHROMIUM_PATH_ENV]: '/env/chrome' },
        isExecutable: (p) => p === '/usr/bin/google-chrome' || p === '/env/chrome',
      },
    );
    expect(found).toMatchObject({ path: undefined, source: undefined, channel: 'msedge' });
    expect(found.searched).not.toContain('/env/chrome');
    expect(found.searched.every((p) => p.includes('edge'))).toBe(true);
  });

  it('finds stable Chrome for channel chrome, never Chromium or Edge', () => {
    const found = findChromium(
      { channel: 'chrome' },
      {
        platform: 'linux',
        env: { PATH: '/usr/bin' },
        isExecutable: (p) =>
          ['/usr/bin/chromium', '/usr/bin/microsoft-edge', '/opt/google/chrome/chrome'].includes(p),
      },
    );
    expect(found.path).toBe('/opt/google/chrome/chrome');
  });

  it('still takes an explicit path first, and a plain string as before', () => {
    expect(
      findChromium(
        { executablePath: '/opt/edge', channel: 'msedge' },
        { isExecutable: () => false },
      ),
    ).toEqual({ path: '/opt/edge', source: 'option', searched: ['/opt/edge'], channel: 'msedge' });
    expect(findChromium({}, { env: { [CHROMIUM_PATH_ENV]: '/env/chrome' } }).source).toBe('env');
  });
});

describe('channelCandidates', () => {
  it('lists only stable Edge, never Beta, Dev or Canary', () => {
    const all = [
      ...channelCandidates('msedge', 'linux', { PATH: '/usr/bin' }, '/home/a'),
      ...channelCandidates('msedge', 'darwin', {}, '/Users/a'),
      ...channelCandidates('msedge', 'win32', { PROGRAMFILES: 'C:\\PF' }, 'C:\\Users\\a'),
    ];
    expect(all.filter((p) => /beta|dev|canary|sxs/i.test(p))).toEqual([]);
  });

  it('looks in /Applications, then ~/Applications on macOS', () => {
    expect(channelCandidates('msedge', 'darwin', {}, '/Users/a')).toEqual([
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Users/a/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ]);
    expect(channelCandidates('chrome', 'darwin', {}, '/Users/a')[0]).toBe(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    );
  });

  it('looks in the 64-bit, 32-bit and per-user program folders on Windows, skipping unset ones', () => {
    expect(
      channelCandidates(
        'msedge',
        'win32',
        {
          PROGRAMFILES: 'C:\\Program Files',
          'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
          LOCALAPPDATA: '',
        },
        'C:\\Users\\a',
      ),
    ).toEqual([
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    ]);
  });

  it('searches PATH, then /opt, without duplicates on Linux', () => {
    expect(channelCandidates('msedge', 'linux', { PATH: '/usr/bin:/usr/bin' }, '/home/a')).toEqual([
      '/usr/bin/microsoft-edge-stable',
      '/usr/bin/microsoft-edge',
      '/opt/microsoft/msedge/msedge',
    ]);
    expect(channelCandidates('msedge', 'linux', {}, '/home/a')).toEqual([
      '/opt/microsoft/msedge/msedge',
    ]);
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

  it('turns off the page content extraction that lays out skipped content (P0-27k)', () => {
    const args = chromiumArgs({ userDataDir: '/tmp/p', headless: true, noSandbox: false });
    // Chrome obeys only the last --disable-features, so all names must be in one flag.
    const disabled = args.filter((a) => a.startsWith('--disable-features='));
    expect(disabled).toHaveLength(1);
    const names = (disabled[0] ?? '').slice('--disable-features='.length).split(',');
    expect(names).toEqual(expect.arrayContaining(['AnnotatedPageContentExtraction', 'Glic']));
  });

  it("merges the caller's feature flags into the launcher's, since Chrome keeps only the last copy", () => {
    const args = chromiumArgs({
      userDataDir: '/tmp/p',
      headless: true,
      noSandbox: false,
      extraArgs: [
        '--disable-features=IsolateOrigins',
        '--lang=de',
        '--enable-features=Translate,Foo:p/1',
        '--disable-features=Bar,IsolateOrigins',
        '--enable-features=Baz',
      ],
    });
    expect(args.filter((a) => a.startsWith('--disable-features'))).toEqual([
      '--disable-features=OptimizationHints,MediaRouter,DialMediaRouteProvider,AnnotatedPageContentExtraction,Glic,IsolateOrigins,Bar',
    ]);
    expect(args.filter((a) => a.startsWith('--enable-features'))).toEqual([
      '--enable-features=Translate,Foo:p/1,Baz',
    ]);
    expect(args.slice(-2)).toEqual(['--lang=de', 'about:blank']);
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

describe('Windows PowerShell script (recorded output)', () => {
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

  it('reads the kill report and the table from their own lines, and says which is missing', () => {
    expect(
      parseWindowsKillOutput(
        '\uFEFFK[{"p":9412,"s":"exited"},{"p":9413,"s":"reused"},{"p":"x","s":1}]\r\nT[{"p":5,"pp":4,"t":2,"c":"x"}]\r\n',
      ),
    ).toEqual({
      killed: [
        { pid: 9412, status: 'exited' },
        { pid: 9413, status: 'reused' },
      ],
      processes: [{ pid: 5, ppid: 4, createdUs: 2, commandLine: 'x' }],
    });
    expect(parseWindowsKillOutput('K{"p":1,"s":"gone"}\r\n')).toEqual({
      killed: [{ pid: 1, status: 'gone' }],
      processes: undefined,
    });
    expect(parseWindowsKillOutput('Hframework\r\nK[]\r\n')).toEqual({
      killed: [],
      processes: undefined,
      handles: 'framework',
    });
    expect(parseWindowsKillOutput('Hsomething\r\nK[]\r\n').handles).toBeUndefined();
    expect(parseWindowsKillOutput('Stop-Process : boom')).toEqual({
      killed: undefined,
      processes: undefined,
    });
  });

  it('pins each process with a handle, checks its creation time, and ends it through that handle', () => {
    const script = windowsKillScript(
      [
        { pid: 9412, createdUs: 1_765_700_000_123_456 },
        { pid: 9413, createdUs: 1_765_700_000_223_456 },
      ],
      2_000,
      true,
    );
    expect(script).toContain('$ids = [long[]]@(9412,9413)');
    expect(script).toContain('$times = [long[]]@(1765700000123456,1765700000223456)');
    expect(script).toContain('$deadline = (Get-Date) + [timespan][long]20000000');
    // Full Language Mode: limited-rights handles through .NET Framework's own kernel32
    // declarations, no emitted P/Invoke (this script is the fallback when AMSI blocks the
    // walk's). The handle is opened first, its creation time checked, and the process ended
    // through it (P0-27n).
    expect(script).toContain("GetType('Microsoft.Win32.NativeMethods', $true)");
    expect(script).toContain(
      '$fx.OpenProcess.Invoke($null, [object[]]@([int]1052673, $false, [int]$id))',
    );
    expect(script).not.toMatch(/DefinePInvokeMethod|DefineDynamicAssembly|Add-Type/);
    const open = script.indexOf('$h = Open-Proc $ids[$i]');
    const born = script.indexOf('$c = Get-Born $h', open);
    const fxReused = script.indexOf("$s = 'reused'", born);
    const end = script.indexOf('elseif (End-Proc $h)', fxReused);
    expect(open).toBeGreaterThan(0);
    expect(
      [born, fxReused, end].every((i, n, all) => i > (n === 0 ? open : (all[n - 1] ?? 0))),
    ).toBe(true);
    // Already exiting: waited for through the handle, then every handle is closed.
    expect(script).toContain("else { $s = 'terminating' }");
    expect(script).toContain("if (Test-Ended $hh[$i] (Get-Left)) { $k[$i].s = 'exited' }");
    expect(script).toContain('foreach ($i in @($hh.Keys)) { try { Close-Proc $hh[$i] } catch {} }');
    // Constrained Language Mode: Get-Process. The handle is opened first, so StartTime,
    // Stop-Process and HasExited all act on the process it opened (review B2).
    const handle = script.indexOf('$null = $p.Handle');
    const startTime = script.indexOf('$p.StartTime', handle);
    const reused = script.indexOf("$s = 'reused'", startTime);
    const stop = script.indexOf('Stop-Process -InputObject $p -Force', reused);
    expect(handle).toBeGreaterThan(end);
    expect(startTime).toBeGreaterThan(handle);
    expect(reused).toBeGreaterThan(startTime);
    expect(stop).toBeGreaterThan(reused);
    expect(script).toContain('-gt 1000) {');
    // What could not be opened, or looked gone, is waited for until it has no threads left.
    expect(script).toContain('Get-CimInstance -ClassName Win32_Process -Filter $f');
    expect(script).toContain("'H' + $hk");
    // Never by PID alone.
    expect(script).not.toMatch(/Stop-Process -Id|taskkill|\.Kill\(/);
    expect(script.indexOf("'K' +")).toBeLessThan(
      script.indexOf('Get-CimInstance -ClassName Win32_Process | Where-Object'),
    );
    expect(script).toContain("'T' + (ConvertTo-Json -InputObject $rows -Compress)");
    // An exited process that someone still holds a handle to stays listed, with no threads.
    expect(script).toContain('Where-Object { $_.ThreadCount -ne 0 }');
    // Fails in Constrained Language Mode, so it is not there (review S5).
    expect(script).not.toContain('OutputEncoding');

    const listOnly = windowsKillScript([], 0, true);
    expect(listOnly).toContain('$ids = [long[]]@()');
    expect(windowsKillScript([], 0, false)).not.toContain("'T' +");
    expect(() => windowsKillScript([{ pid: 1.5, createdUs: 1 }], 0, true)).toThrow(TypeError);
    expect(() => windowsKillScript([{ pid: 1, createdUs: Number.NaN }], 0, true)).toThrow(
      TypeError,
    );
  });

  it('runs Windows PowerShell by its full path, with the script encoded and a timeout', async () => {
    const calls: [string, readonly string[], number][] = [];
    const run: RunCommandAsync = (file, args, timeoutMs) => {
      calls.push([file, args, timeoutMs]);
      return Promise.resolve({
        stdout: 'K[]\r\nT[{"p":9400,"pp":1,"t":5,"c":"chrome.exe"}]',
        stderr: '',
      });
    };
    const listing = await listWindowsProcesses({ run, env: { SystemRoot: 'D:\\Win' } });
    expect(listing.processes).toEqual([
      { pid: 9400, ppid: 1, createdUs: 5, commandLine: 'chrome.exe' },
    ]);
    expect(listing.failure).toBeUndefined();
    expect(calls).toHaveLength(1);
    const [file, args, timeoutMs] = calls[0] ?? ['', [], 0];
    expect(file).toBe('D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(args.slice(0, 4)).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
    ]);
    // A lone listing usually starts PowerShell cold.
    expect(timeoutMs).toBe(WINDOWS_FIRST_LIST_TIMEOUT_MS);
    const script = Buffer.from(args[4] ?? '', 'base64').toString('utf16le');
    expect(script).toContain('Get-CimInstance -ClassName Win32_Process');
    await listWindowsProcesses({ run, timeoutMs: 30_000 });
    expect(calls[1]?.[2]).toBe(30_000);

    const killed = await runWindowsProcessScript({
      run: () => Promise.resolve({ stdout: 'K[{"p":9412,"s":"exited"}]\nT[]', stderr: '' }),
      targets: [{ pid: 9412, createdUs: 7 }],
      waitMs: 500,
      list: true,
      timeoutMs: 5_500,
    });
    expect(killed).toMatchObject({ killed: [{ pid: 9412, status: 'exited' }], processes: [] });
    expect(killed.failure).toBeUndefined();
  });

  it('says why a run failed: the error, how long it took and the end of stderr', async () => {
    let t = 0;
    const now = () => t;
    const failed = await listWindowsProcesses({
      now,
      run: () => {
        t += 5_012;
        return Promise.resolve({
          stdout: '',
          stderr: 'Get-CimInstance : Call cancelled\r\n    + CategoryInfo : OperationStopped\r\n',
          error: 'timed out after 5000 ms',
        });
      },
    });
    expect(failed.processes).toBeUndefined();
    expect(failed.elapsedMs).toBe(5_012);
    expect(failed.failure).toBe(
      'Windows PowerShell (Get-CimInstance Win32_Process) timed out after 5000 ms, after 5012 ms; stderr: Get-CimInstance : Call cancelled + CategoryInfo : OperationStopped',
    );
    const garbled = await listWindowsProcesses({
      now,
      run: () => Promise.resolve({ stdout: 'Access denied', stderr: '' }),
    });
    expect(garbled.failure).toBe(
      'Windows PowerShell (Get-CimInstance Win32_Process) printed something other than expected ("Access denied"), after 0 ms',
    );
    // The kills were reported before the listing failed: they are kept.
    const half = await runWindowsProcessScript({
      now,
      run: () =>
        Promise.resolve({
          stdout: 'K[{"p":9412,"s":"alive"}]\r\n',
          stderr: '',
          error: 'exited with 1',
        }),
      targets: [{ pid: 9412, createdUs: 7 }],
      list: true,
      timeoutMs: 5_000,
    });
    expect(half.killed).toEqual([{ pid: 9412, status: 'alive' }]);
    expect(half.processes).toBeUndefined();
    expect(half.failure).toMatch(/exited with 1/);
  });
});

describe('Windows tree walk script (recorded output)', () => {
  const req: WindowsTreeWalkRequest = {
    browserPid: 9400,
    notBeforeUs: 1_765_700_000_000_000,
    waitMs: 2_000,
  };

  it('snapshots natively, ends the browser first through its handle, and walks by creation time', () => {
    const script = windowsTreeKillScript(req);
    // No upper bound: Node holds the browser's handle during a blocking walk.
    expect(script).toContain('$roots[[long]9400] = @([long]1765700000000000, [long]0)');
    expect(script).toContain('$order = @([long]9400)');
    expect(script).toContain('$forceCim = $false');
    expect(script).toContain("@('NtQuerySystemInformation', 'ntdll.dll', [int]");
    // Kills open each process with only PROCESS_TERMINATE, PROCESS_QUERY_LIMITED_INFORMATION
    // and SYNCHRONIZE (0x101001), and are waited on through those handles.
    expect(script).toContain('$nt::OpenProcess(1052673, $false, [int]$id)');
    expect(script).toContain('$nt::GetProcessTimes($h, [ref]$c');
    // With an exit code Chrome does not use (0x50524D00), so a kill by Prism can be told apart.
    expect(WINDOWS_KILL_EXIT_CODE).toBe(1_347_570_944);
    expect(script).toContain('$nt::TerminateProcess($h, 1347570944)');
    expect(script).toContain('[int]1347570944))');
    // The CIM snapshot (opt-out) uses .NET Framework's declarations, with the same rights.
    expect(script).toContain("GetType('Microsoft.Win32.NativeMethods', $true)");
    expect(script).toContain("if ($hk -ne 'get-process') {");
    // A process already exiting refuses TerminateProcess: it is waited for, not given up on.
    expect(script).toContain("$s = 'terminating'");
    // Each pass closes the handles it held once it has waited for them, and a process opened
    // again does not leak its earlier handle (P0-27n).
    expect(script).toContain('Close-Proc $nheld[$r.p]; $nheld[$r.p] = $h; $h = $null');
    expect(script).toContain(
      'foreach ($q in @($nheld.Keys)) { try { Close-Proc $nheld[$q] } catch {} }',
    );
    expect(script).toContain('$null = $nt::CloseHandle($h)');
    // What a pass could not open, or found gone, is waited for by snapshot (P0-27n).
    expect(script).toContain(
      'foreach ($x in @(Get-Snap)) { $t = $unheld[$x.p]; if ($null -ne $t -and $x.t -eq $t) { $polled[$x.p] = $true } }',
    );
    // One that could not be opened and has left since is reported gone, not as an error.
    expect(script).toContain("$k[[string]$q] -like 'error: *') { $k[[string]$q] = 'gone' }");
    // What a pass ended but could not see exit keeps its report (P0-38): a later pass does not
    // open it again (which reported it gone, or an error), and it is `exited` once it has left.
    expect(script).toContain('$ended[$r.p] = $r.t }');
    expect(script).toContain("$s = 'alive'; $ended[$r.p] = $r.t }");
    expect(script).toContain('    if ($ended[$r.p] -eq $r.t) { continue }');
    expect(script).toContain(
      "foreach ($q in @($ended.Keys)) { if ($live[$q] -ne $ended[$q]) { $k[[string]$q] = 'exited'; $ended.Remove($q) } }",
    );
    expect(script).toContain(
      "if ($ended[$q] -eq $unheld[$q]) { $k[[string]$q] = 'exited'; $ended.Remove($q) }",
    );
    // Seen exit through its handle is not enough to forget it: a later snapshot can still
    // count its threads (PR #108's Windows CI).
    expect(script).not.toMatch(/-eq 'exited'\) \{ \$ended\.Remove/);
    expect(script.indexOf('    if ($ended[$r.p] -eq $r.t) { continue }')).toBeLessThan(
      script.indexOf('$h = Open-Proc $r.p'),
    );
    expect(script).toContain('h = $hk;');
    // A browser ended before an empty first snapshot is still waited for (P0-27n).
    expect(script.lastIndexOf("if ($bk[[string]$q] -ne 'alive') { continue }")).toBeGreaterThan(
      script.indexOf('for ($round = 0; ; $round++) {'),
    );
    // Constrained Language Mode refuses [pscustomobject] casts.
    expect(script).not.toContain('[pscustomobject]');
    // An exited process held open by someone has no threads: skipped.
    expect(script).toContain('if ($r.ThreadCount -eq 0) { continue }');
    expect(script).toContain('ReadInt32($buf, $off + 4) -gt 0');
    expect(script).toContain('PreserveSig');
    // Constrained Language Mode (or the opt-out): no emitted method, so CIM.
    expect(script).toContain('if (-not $forceCim) { try {');
    expect(script).toContain('Get-CimInstance -ClassName Win32_Process');
    // Get-Tree's rules themselves run on Windows CI (windowsTreeSelectionScript tests).
    expect(script).toContain('function Get-Tree($rows) {');
    // Every kill goes through a handle whose creation time matched the snapshot.
    expect(script).toContain('Stop-Process -InputObject $b -Force');
    expect(script).toContain('Stop-Process -InputObject $p -Force');
    expect(script.indexOf('Stop-Process -InputObject $b')).toBeLessThan(
      script.indexOf('Stop-Process -InputObject $p'),
    );
    expect(script).not.toMatch(/Stop-Process -Id|taskkill|\.Kill\(/);
    expect(script).toContain("'W' + (ConvertTo-Json -InputObject $out -Compress -Depth 4)");

    const after = windowsTreeKillScript(
      {
        ...req,
        notAfterUs: 1_765_700_009_000_000,
        others: [{ pid: 9500, notBeforeUs: 1_765_700_001_000_000 }],
        forceCim: true,
      },
      1,
    );
    expect(after).toContain(
      '$roots[[long]9400] = @([long]1765700000000000, [long]1765700009000000)',
    );
    expect(after).toContain('$roots[[long]9500] = @([long]1765700001000000, [long]0)');
    expect(after).toContain('$order = @([long]9400, [long]9500)');
    expect(after).toContain('$forceCim = $true');
    // A browser given an upper bound is not looked at, and says so (P0-38).
    expect(after).toContain("if ($w[1] -gt 0) { $bs = 'skipped' }");
    // When the first snapshot had been taken, for whoever checks what it could not have seen.
    expect(after).toContain('if ($round -eq 0) { $f = Get-Us (Get-Date) }');
    expect(after).toContain('l = @($left); f = $f }');
    expect(after).toContain('$round -ge 1');
    expect(() => windowsTreeKillScript({ ...req, notBeforeUs: 1.5 })).toThrow(TypeError);
    expect(() => windowsTreeKillScript({ ...req, browserPid: Number.NaN })).toThrow(TypeError);
    expect(() => windowsTreeKillScript({ ...req, waitMs: Number.NaN })).toThrow(TypeError);
    expect(() => windowsTreeKillScript({ ...req, others: [{ pid: 1, notBeforeUs: 0.5 }] })).toThrow(
      TypeError,
    );
  });

  it('builds a selection-only script around the same Get-Tree, for Windows tests', () => {
    const script = windowsTreeSelectionScript(req, [
      { pid: 9412, ppid: 9400, createdUs: 1_765_700_000_000_100, commandLine: undefined },
    ]);
    expect(script).toContain('function Get-Tree($rows) {');
    expect(script).toContain(
      '$rows = @(@{ p = [long]9412; pp = [long]9400; t = [long]1765700000000100 })',
    );
    expect(script).not.toMatch(/Stop-Process|Get-Snap/);
    expect(() =>
      windowsTreeSelectionScript(req, [{ pid: 1.5, ppid: 1, createdUs: 1, commandLine: '' }]),
    ).toThrow(TypeError);
  });

  it('parses the W line, also when ConvertTo-Json unwrapped one-element arrays', () => {
    expect(
      parseWindowsTreeKillOutput(
        '\uFEFFW{"n":"native","b":"exited","k":[{"p":9412,"s":"exited"},{"p":9413,"s":"error: Access is denied."}],"l":[9413]}\r\n',
      ),
    ).toEqual({
      snapshot: 'native',
      browser: 'exited',
      killed: [
        { pid: 9412, status: 'exited' },
        { pid: 9413, status: 'error: Access is denied.' },
      ],
      remaining: [9413],
    });
    expect(
      parseWindowsTreeKillOutput(
        'W{"n":"cim","h":"framework","b":"gone","k":{"p":9412,"s":"exited"},"l":9413}',
      ),
    ).toEqual({
      snapshot: 'cim',
      handles: 'framework',
      browser: 'gone',
      killed: [{ pid: 9412, status: 'exited' }],
      remaining: [9413],
    });
    expect(parseWindowsTreeKillOutput('W{"n":"native","b":"gone","k":[],"l":[]}')).toEqual({
      snapshot: 'native',
      browser: 'gone',
      killed: [],
      remaining: [],
    });
    expect(
      parseWindowsTreeKillOutput('W{"n":"cim","b":"skipped","k":[],"l":[],"f":1765700001234567}'),
    ).toEqual({
      snapshot: 'cim',
      browser: 'skipped',
      killed: [],
      remaining: [],
      firstSnapshotUs: 1_765_700_001_234_567,
    });
    expect(parseWindowsTreeKillOutput('W{"n":"cim","k":[],"l":[],"f":0}')).toEqual({
      snapshot: 'cim',
      killed: [],
      remaining: [],
    });
    expect(parseWindowsTreeKillOutput('')).toBeUndefined();
    expect(parseWindowsTreeKillOutput('W{not json')).toBeUndefined();
    expect(parseWindowsTreeKillOutput('W{"l":"x"}')).toBeUndefined();
  });

  it('reads per-browser statuses', () => {
    expect(
      parseWindowsTreeKillOutput(
        'W{"n":"native","b":[{"p":9400,"s":"unverified"},{"p":9500,"s":"exited"}],"k":[],"l":[]}',
      ),
    ).toEqual({
      snapshot: 'native',
      browser: 'unverified',
      browsers: [
        { pid: 9400, status: 'unverified' },
        { pid: 9500, status: 'exited' },
      ],
      killed: [],
      remaining: [],
    });
  });

  it('runs Windows PowerShell with the encoded script, and says why a walk did not report', async () => {
    const calls: { file: string; args: readonly string[]; timeoutMs: number }[] = [];
    const ok: RunCommandAsync = (file, args, timeoutMs) => {
      calls.push({ file, args, timeoutMs });
      return Promise.resolve({
        stdout: 'W{"n":"native","b":"gone","k":[],"l":[]}\r\n',
        stderr: '',
      });
    };
    const walked: WindowsTreeWalkResult = await runWindowsTreeKill(req, 8_000, ok);
    expect(walked).toMatchObject({ snapshot: 'native', killed: [], remaining: [] });
    expect(walked.failure).toBeUndefined();
    expect(calls[0]?.file).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    expect(calls[0]?.timeoutMs).toBe(8_000);
    const encoded = calls[0]?.args[calls[0].args.length - 1] ?? '';
    expect(Buffer.from(encoded, 'base64').toString('utf16le')).toBe(windowsTreeKillScript(req));

    const blocked: RunCommandAsync = () =>
      Promise.resolve({
        stdout: '',
        stderr: 'Program blocked by group policy',
        error: 'exited with 1',
      });
    const failed = await runWindowsTreeKill(req, 8_000, blocked);
    expect(failed.failure).toMatch(
      /^the tree walk \(Windows PowerShell\) exited with 1, after \d+ ms; stderr: Program blocked by group policy$/,
    );
    expect(failed.remaining).toEqual([]);
  });
});

describe('runCommandAsync (real processes)', () => {
  it('closes stdin, so a command that reads stdin to its end still exits (review B1)', async () => {
    // With stdin left as an open pipe (what execFile does), this command would wait for it
    // until the timeout; Windows PowerShell can do the same.
    const out = await runCommandAsync(
      process.execPath,
      ['-e', "process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('done'))"],
      20_000,
    );
    expect(out).toEqual({ stdout: 'done', stderr: '' });
  });

  it('reports a failing command with its stderr, and a timeout without waiting for the command', async () => {
    const failed = await runCommandAsync(
      process.execPath,
      ['-e', "process.stderr.write('bad'); process.exit(3)"],
      20_000,
    );
    expect(failed).toEqual({ stdout: '', stderr: 'bad', error: 'exited with 3' });
    const started = performance.now();
    const slow = await runCommandAsync(
      process.execPath,
      ['-e', "process.stdout.write('started'); setInterval(() => {}, 1000)"],
      1_000,
    );
    expect(slow.error).toBe('timed out after 1000 ms');
    expect(performance.now() - started).toBeLessThan(10_000);
    const missing = await runCommandAsync(join(tmpdir(), 'prism-no-such-command'), [], 5_000);
    expect(missing.error).toMatch(/ENOENT/);
  }, 30_000);
});

describe('stallTolerantClock', () => {
  it('counts short steps in full and a blocked gap only up to maxStepMs', () => {
    let t = 1_000;
    const clock = stallTolerantClock({ now: () => t, maxStepMs: 250, maxStallMs: 5_000 });
    const start = clock.now();
    t += 50;
    expect(clock.now() - start).toBe(50);
    // The event loop was blocked for 4 s between two polls: 250 ms of it counts.
    t += 4_000;
    expect(clock.now() - start).toBe(300);
    expect(clock.stalledMs()).toBe(3_750);
    // An awaited command is not a stall: resync counts it in full.
    t += 1_500;
    clock.resync();
    expect(clock.now() - start).toBe(1_800);
    expect(clock.stalledMs()).toBe(3_750);
  });

  it('never lags the real clock by more than maxStallMs, so a wait on it cannot hang', async () => {
    let t = 0;
    const clock = stallTolerantClock({ now: () => t, maxStepMs: 250, maxStallMs: 5_000 });
    // Every poll finds the event loop blocked for 4 s: without the limit a 3 s bound would
    // take 12 polls (48 s); with it, the wait ends once 3 s + 5 s of real time passed.
    const gone = await waitUntilGone(() => true, {
      timeoutMs: 3_000,
      now: clock.now,
      sleep: () => {
        t += 4_000;
        return Promise.resolve();
      },
    });
    expect(gone).toBe(false);
    expect(t).toBeGreaterThanOrEqual(8_000);
    expect(t).toBeLessThanOrEqual(12_000);
    expect(clock.stalledMs()).toBe(5_000);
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

  it('takes no child through a parent when either has no creation time (review nit)', () => {
    // Windows gives no creation time for a few system processes: such a pair cannot be
    // ordered, so a reused parent PID could not be told apart.
    const table = [
      row(9400, 6520, 0, `chrome.exe --user-data-dir=${dir}`),
      row(4000, 9400, 0, 'unrelated.exe'),
      row(4001, 9400, 50, 'unrelated-too.exe'),
      row(9412, 6520, 110, `chrome.exe --user-data-dir=${dir}`),
      row(4002, 9412, 0, 'no-time.exe'),
    ];
    // Named by the profile: taken whatever its time; through a parent: only with both times.
    expect(windowsBrowserTree(table, dir)).toEqual([9400, 9412]);
    expect(windowsBrowserTreeRows(table, dir).map((r) => r.createdUs)).toEqual([0, 110]);
  });

  it('finds nothing for an empty folder name', () => {
    expect(windowsBrowserTree([row(1, 0, 0, 'x \\ y')], '')).toEqual([]);
  });
});

/**
 * A fake Windows: a process table, what the tree walk and the PowerShell kill-and-list
 * script do to it (checking creation times like the script does), and when Node sees the
 * browser exit, all driven by the test.
 */
function fakeWindows(dir: string) {
  interface Proc extends WindowsProcess {
    alive: boolean;
    /** Steps it survives after being ended (teardown takes time); 0 while not dying. */
    dyingProbes: number;
    /** Never dies (a process we cannot end). */
    immortal?: boolean;
    /** The script cannot open or end it: this message. */
    refuse?: string;
  }
  let time = 0;
  // Creation times in µs since the epoch: the fake browser launched at 100 s (wall clock), and
  // everything the tests add is created after that unless they say otherwise.
  const launchedAtMs = 100_000;
  let created = launchedAtMs * 1_000 + 1_000;
  const procs = new Map<number, Proc>();
  const browser = {
    exited: false,
    killedByHandle: 0,
    /** Steps after the kill until Node sees the exit; Infinity: never. */
    exitAfterProbes: 0,
    /** The exit event is queued: Node sees it only once pending I/O runs. */
    exitOnYield: false,
    terminating: false,
    /** `Date.now()` when Node saw the exit (ms); far after every creation time by default. */
    exitSeenAtMs: 1_000_000,
  };
  const events: string[] = [];
  const terminated: number[] = [];
  const runs: { targets: WindowsKillTarget[]; waitMs: number; timeoutMs: number; at: number }[] =
    [];
  const reports: WindowsKillReport[][] = [];
  let beforeRun: ((n: number) => void) | undefined;
  let failListing = false;
  let runDurationMs = (_n: number) => 0;
  let walkResult: string | undefined;
  let walkMs = 0;
  let beforeWalkRound: ((round: number) => void) | undefined;
  const walks: { req: WindowsTreeWalkRequest; timeoutMs: number; at: number }[] = [];
  /** Extra time each sleep takes (the event loop was blocked), by sleep number from 1. */
  let stall: (n: number) => number = () => 0;
  let sleeps = 0;
  let yields = 0;
  /** What the tree walk does (see windowsTreeKillScript), on this fake table. */
  const walk = (req: WindowsTreeWalkRequest, timeoutMs: number): WindowsTreeWalkResult => {
    walks.push({ req, timeoutMs, at: time });
    if (walkMs > timeoutMs) {
      time += timeoutMs;
      return {
        killed: [],
        remaining: [],
        elapsedMs: timeoutMs,
        failure: `the tree walk (Windows PowerShell) timed out after ${String(timeoutMs)} ms`,
      };
    }
    time += walkMs;
    if (walkResult !== undefined) {
      return { killed: [], remaining: [], elapsedMs: walkMs, failure: walkResult };
    }
    const P = req.browserPid;
    let low = req.notBeforeUs;
    const high = req.notAfterUs ?? 0;
    let browserStatus = high > 0 ? 'skipped' : 'gone';
    if (high <= 0) {
      const b = procs.get(P);
      if (b?.alive === true) {
        if (b.createdUs < low - 1_000) browserStatus = 'unverified';
        else {
          low = b.createdUs;
          end(b);
          browser.terminating = true;
          browserStatus = 'alive';
        }
      }
    }
    const tree = (): Proc[] => {
      const rows = [...procs.values()].filter((p) => p.alive);
      const born = new Map<number, number>();
      for (const r of rows) {
        if (r.pid !== P && r.ppid === P && r.createdUs > 0 && r.createdUs >= low) {
          if (high <= 0 || r.createdUs <= high) born.set(r.pid, r.createdUs);
        }
      }
      for (let grew = true; grew; ) {
        grew = false;
        for (const r of rows) {
          const parent = born.get(r.ppid);
          if (r.pid === P || born.has(r.pid) || parent === undefined) continue;
          if (r.createdUs > 0 && r.createdUs >= parent) {
            born.set(r.pid, r.createdUs);
            grew = true;
          }
        }
      }
      return rows.filter((r) => born.has(r.pid));
    };
    const killed = new Map<number, string>();
    let remaining: number[] = [];
    for (let round = 0; ; round++) {
      beforeWalkRound?.(round);
      const members = tree();
      if (members.length === 0 || round >= 3) {
        remaining = members.map((r) => r.pid);
        break;
      }
      const ended: Proc[] = [];
      for (const r of members) {
        if (r.refuse !== undefined) killed.set(r.pid, `error: ${r.refuse}`);
        else {
          end(r);
          ended.push(r);
          killed.set(r.pid, 'alive');
        }
      }
      for (let waited = 0; waited < req.waitMs && ended.some((r) => r.alive); waited += 20) {
        time += 20;
        step();
      }
      for (const r of ended) if (!r.alive) killed.set(r.pid, 'exited');
    }
    return {
      snapshot: req.forceCim === true ? 'cim' : 'native',
      browser: browserStatus,
      killed: [...killed].map(([pid, status]) => ({ pid, status })),
      remaining,
      elapsedMs: walkMs,
    };
  };
  const add = (pid: number, ppid: number, commandLine: string, extra: Partial<Proc> = {}) => {
    procs.set(pid, {
      pid,
      ppid,
      createdUs: created++,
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
    if (browser.terminating && !browser.exited && !browser.exitOnYield) {
      if (browser.exitAfterProbes > 0) browser.exitAfterProbes--;
      else browser.exited = true;
    }
  };
  const end = (p: Proc) => {
    terminated.push(p.pid);
    if (p.alive && p.immortal !== true) p.dyingProbes ||= 1;
  };
  const os = {
    procs,
    browser,
    events,
    terminated,
    runs,
    walks,
    reports,
    add,
    launchedAtMs,
    get time() {
      return time;
    },
    get yields() {
      return yields;
    },
    /** Runs before each PowerShell run (n counts from 1). */
    onRun(fn: (n: number) => void) {
      beforeRun = fn;
    },
    failListings() {
      failListing = true;
    },
    runsTake(fn: (n: number) => number) {
      runDurationMs = fn;
    },
    walkFails(why: string) {
      walkResult = why;
    },
    /** How long each tree walk takes (fake time); past its timeout it fails as timed out. */
    walkTakes(ms: number) {
      walkMs = ms;
    },
    /** Runs before each kill pass of a tree walk (round counts from 0). */
    onWalkRound(fn: (round: number) => void) {
      beforeWalkRound = fn;
    },
    stallSleeps(fn: (n: number) => number) {
      stall = fn;
    },
    options(timeoutMs = 3_000): WindowsTreeKillOptions & { now: () => number } {
      return {
        browserPid: 9400,
        userDataDir: dir,
        timeoutMs,
        browserExited: () => browser.exited,
        killBrowser: () => {
          events.push('killBrowser');
          browser.killedByHandle++;
          browser.terminating = true;
          const p = procs.get(9400);
          if (p !== undefined && p.alive) p.dyingProbes ||= 1;
        },
        launchedAtMs,
        exitSeenAtMs: () => (browser.exited ? browser.exitSeenAtMs : undefined),
        walkTreeBlocking: (req, walkTimeoutMs) => {
          events.push('walk');
          return walk(req, walkTimeoutMs);
        },
        walkTree: (req, walkTimeoutMs) => {
          events.push('walk after exit');
          return Promise.resolve(walk(req, walkTimeoutMs));
        },
        killAndList: (targets, waitMs, runTimeoutMs) => {
          events.push(
            targets.length === 0 ? 'run' : `run ${targets.map((t) => String(t.pid)).join(',')}`,
          );
          runs.push({ targets: [...targets], waitMs, timeoutMs: runTimeoutMs, at: time });
          beforeRun?.(runs.length);
          const killed: WindowsKillReport[] = targets.map((t) => {
            const p = procs.get(t.pid);
            if (p === undefined || !p.alive) return { pid: t.pid, status: 'gone' };
            if (p.createdUs !== t.createdUs) return { pid: t.pid, status: 'reused' };
            if (t.createdUs <= 0) return { pid: t.pid, status: 'unverified' };
            if (p.refuse !== undefined) return { pid: t.pid, status: `error: ${p.refuse}` };
            end(p);
            return { pid: t.pid, status: 'alive' };
          });
          for (let waited = 0; waited < waitMs; waited += 20) {
            const ended = killed.filter((k) => k.status === 'alive');
            if (ended.every((k) => procs.get(k.pid)?.alive !== true)) break;
            time += 20;
            step();
          }
          const final = killed.map((k) =>
            k.status === 'alive' && procs.get(k.pid)?.alive !== true
              ? { pid: k.pid, status: 'exited' }
              : k,
          );
          reports.push(final);
          const duration = runDurationMs(runs.length);
          const startedAt = runs[runs.length - 1]?.at ?? time;
          // The run's timeout covers its wait and its listing.
          if (time - startedAt + duration > runTimeoutMs) {
            time = startedAt + runTimeoutMs;
            step();
            return Promise.resolve({
              killed: final,
              processes: undefined,
              failure: `Windows PowerShell (Get-CimInstance Win32_Process) timed out after ${String(runTimeoutMs)} ms`,
              elapsedMs: runTimeoutMs,
            });
          }
          time += duration;
          step();
          if (failListing) {
            return Promise.resolve({
              killed: final,
              processes: undefined,
              failure:
                'Windows PowerShell (Get-CimInstance Win32_Process) exited with 1, after 0 ms',
              elapsedMs: duration,
            });
          }
          const rows = [...procs.values()].filter((p) => p.alive);
          return Promise.resolve({
            killed: final,
            processes: rows.map(({ pid, ppid, createdUs, commandLine }) => ({
              pid,
              ppid,
              createdUs,
              commandLine,
            })),
            elapsedMs: duration,
          });
        },
        now: () => time,
        sleep: (ms: number) => {
          // Time passes, so the OS makes progress on what it is tearing down.
          time += ms + stall(++sleeps);
          step();
          return Promise.resolve();
        },
        yieldToIo: () => {
          yields++;
          if (browser.terminating && browser.exitOnYield) browser.exited = true;
          return Promise.resolve();
        },
      };
    },
  };
  return os;
}

describe('killWindowsBrowserTree (fake Windows)', () => {
  const dir = 'C:\\Temp\\prism-chromium-abc123';
  const chrome = (type: string) => `chrome.exe --type=${type} --user-data-dir=${dir}`;
  /** A hung browser with two renderers it started. */
  const hung = () => {
    const os = fakeWindows(dir);
    os.add(9400, 6520, `chrome.exe --user-data-dir=${dir}`);
    os.add(9412, 9400, chrome('renderer'));
    os.add(9413, 9400, chrome('renderer'));
    return os;
  };
  /**
   * A hung browser and a process of its tree that /T cannot reach (its parent is gone), with
   * the walk failing, so the teardown falls back to listing.
   */
  const withOrphan = (extra: Parameters<ReturnType<typeof fakeWindows>['add']>[3] = {}) => {
    const os = fakeWindows(dir);
    os.add(9400, 6520, `chrome.exe --user-data-dir=${dir}`);
    os.add(9412, 7777, chrome('utility'), extra);
    os.add(77, 1, 'svchost.exe');
    os.walkFails('exited with 255');
    return os;
  };

  it('after a clean exit, kills nothing through the PID and lists once to confirm nothing is left', async () => {
    const os = fakeWindows(dir);
    os.browser.exited = true;
    os.add(77, 1, 'svchost.exe');
    const result = await killWindowsBrowserTree(os.options());
    expect(result).toEqual({
      mode: 'clean-exit',
      remaining: [],
      walkSnapshot: 'native',
      stalledMs: 0,
    });
    // Not blocking, and bounded to the window in which the PID was the browser's: it may
    // belong to another program by now.
    expect(os.events).toEqual(['walk after exit']);
    expect(os.walks[0]?.req).toEqual({
      browserPid: 9400,
      notBeforeUs: (os.launchedAtMs - WINDOWS_CLOCK_SLACK_MS) * 1_000,
      notAfterUs: (os.browser.exitSeenAtMs + WINDOWS_CLOCK_SLACK_MS) * 1_000,
      waitMs: 2_000,
    });
    // Within the teardown budget, not the 20 s a cold start may need.
    expect(os.walks[0]?.timeoutMs).toBe(WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS);
    expect(windowsKillOutcome(9400, result, os.time)).toEqual({ cleared: true });
  });

  it('does not report a clean exit cleared while its children still run (P0-27m)', async () => {
    // PR #79's Windows run: the browser process exited on its own (its CDP pipe was closed),
    // and its network service, GPU process and renderers were still alive. kill() said
    // cleared without looking.
    const os = fakeWindows(dir);
    os.browser.exited = true;
    os.add(1072, 9400, chrome('utility --utility-sub-type=network.mojom.NetworkService'));
    os.add(4984, 9400, chrome('gpu-process'));
    os.add(10008, 9400, chrome('renderer'));
    os.add(77, 1, 'svchost.exe');
    const result = await killWindowsBrowserTree(os.options());
    expect(os.events).toEqual(['walk after exit']);
    expect(os.terminated).toEqual([1072, 4984, 10008]);
    expect(result).toEqual({
      mode: 'clean-exit',
      remaining: [],
      walkSnapshot: 'native',
      stalledMs: 0,
    });
    expect(windowsKillOutcome(9400, result, os.time)).toEqual({ cleared: true });
    expect(os.procs.get(77)?.alive).toBe(true);
    expect(os.browser.killedByHandle).toBe(0);
  });

  it('after a clean exit, reports what it could not end, and never cleared without a listing (P0-27m)', async () => {
    const stuck = fakeWindows(dir);
    stuck.browser.exited = true;
    stuck.add(10528, 9400, chrome('renderer'), { immortal: true });
    const left = await killWindowsBrowserTree(stuck.options());
    expect(left).toMatchObject({ mode: 'clean-exit', remaining: [10528] });
    expect(windowsKillOutcome(9400, left, 3_010)).toEqual({
      cleared: false,
      warning:
        'Browser 9400 did not shut down cleanly: browser processes were still alive 3010 ms after it exited on its own (PIDs 10528).',
    });

    const unlisted = fakeWindows(dir);
    unlisted.browser.exited = true;
    unlisted.add(10528, 9400, chrome('renderer'));
    unlisted.walkFails('exited with 1');
    unlisted.failListings();
    const unchecked = await killWindowsBrowserTree(unlisted.options());
    expect(unchecked).toMatchObject({ mode: 'clean-exit', remaining: [] });
    expect(windowsKillOutcome(9400, unchecked, 900)).toEqual({
      cleared: false,
      warning:
        'Browser 9400 did not shut down cleanly: the browser process exited on its own, but its other processes could not be listed (Windows PowerShell (Get-CimInstance Win32_Process) exited with 1, after 0 ms), so they were not checked.',
    });

    // A cold PowerShell start that misses the budget leaves no time to list either.
    const cold = fakeWindows(dir);
    cold.browser.exited = true;
    cold.walkTakes(14_400);
    const late = await killWindowsBrowserTree(cold.options());
    expect(cold.walks.map((r) => r.timeoutMs)).toEqual([WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS]);
    expect(cold.runs).toEqual([]);
    expect(late.listFailure).toBe('no time was left to list processes after the tree walk');
    expect(windowsKillOutcome(9400, late, cold.time)).toMatchObject({ cleared: false });
  });

  it('on request, checks a clean exit for leftovers, reports them and ends them (checked)', async () => {
    const os = fakeWindows(dir);
    os.browser.exited = true;
    os.add(9412, 9400, chrome('renderer'));
    os.add(9430, 9400, `chrome.exe --type=crashpad-handler "--database=${dir}\\Crashpad"`);
    os.add(77, 1, 'svchost.exe');
    const result = await killWindowsBrowserTree({ ...os.options(), diagnoseCleanExit: true });
    expect(result).toMatchObject({ mode: 'clean-exit', remaining: [] });
    expect(result.leftovers?.map((row) => row.pid)).toEqual([9412, 9430]);
    expect(os.events).toEqual(['run', 'run 9412,9430']);
    expect(os.reports[1]).toEqual([
      { pid: 9412, status: 'exited' },
      { pid: 9430, status: 'exited' },
    ]);
    expect(os.procs.get(77)?.alive).toBe(true);
    expect(os.browser.killedByHandle).toBe(0);

    const clean = fakeWindows(dir);
    clean.browser.exited = true;
    clean.add(77, 1, 'svchost.exe');
    const nothing = await killWindowsBrowserTree({ ...clean.options(), diagnoseCleanExit: true });
    expect(nothing).toMatchObject({ mode: 'clean-exit', remaining: [], leftovers: [] });
    expect(clean.events).toEqual(['run']);
  });

  it('walks the tree, blocking, while the hung browser runs, then its handle, and lists nothing (P0-27j)', async () => {
    const os = hung();
    const result = await killWindowsBrowserTree(os.options());
    expect(result).toEqual({ mode: 'walked', remaining: [], walkSnapshot: 'native', stalledMs: 0 });
    expect(os.events).toEqual(['walk', 'killBrowser']);
    // The browser first, so it cannot start or restart children, then its tree.
    expect(os.terminated).toEqual([9400, 9412, 9413]);
    // No upper bound: Node holds the browser's handle for the whole (blocking) walk.
    expect(os.walks[0]?.req.notAfterUs).toBeUndefined();
    expect(os.walks[0]?.timeoutMs).toBe(WINDOWS_TREE_WALK_TIMEOUT_MS);
    expect(os.runs).toEqual([]);
    expect(windowsKillOutcome(9400, result, os.time)).toEqual({ cleared: true });
  });

  it('never ends what an earlier owner of the browser PID left running (P0-27j)', async () => {
    // taskkill /T took every process whose recorded parent PID was the browser's: also one
    // started, before the browser existed, by an earlier process that had that PID.
    const os = fakeWindows(dir);
    os.add(5555, 9400, 'backup.exe', { createdUs: os.launchedAtMs * 1_000 - 3_600_000_000 });
    os.add(5556, 5555, 'backup-worker.exe');
    os.add(9400, 6520, `chrome.exe --user-data-dir=${dir}`);
    os.add(9412, 9400, chrome('renderer'));
    const result = await killWindowsBrowserTree(os.options());
    expect(result).toMatchObject({ mode: 'walked', remaining: [] });
    expect(os.terminated).toEqual([9400, 9412]);
    expect(os.procs.get(5555)?.alive).toBe(true);
    expect(os.procs.get(5556)?.alive).toBe(true);
    expect(windowsKillOutcome(9400, result, os.time)).toEqual({ cleared: true });
  });

  it('after a clean exit, leaves alone what a later owner of the PID started (P0-27j)', async () => {
    const os = fakeWindows(dir);
    os.add(9412, 9400, chrome('network'));
    os.browser.exited = true;
    os.browser.exitSeenAtMs = os.launchedAtMs + 5_000;
    // Windows gave PID 9400 to another program, which started a child of its own.
    const later = (os.launchedAtMs + 60_000) * 1_000;
    os.add(9400, 700, 'notepad.exe', { createdUs: later });
    os.add(9450, 9400, 'notepad-helper.exe', { createdUs: later + 10 });
    const result = await killWindowsBrowserTree(os.options());
    expect(result).toMatchObject({ mode: 'clean-exit', remaining: [] });
    expect(os.terminated).toEqual([9412]);
    expect(os.procs.get(9400)?.alive).toBe(true);
    expect(os.procs.get(9450)?.alive).toBe(true);
  });

  it('reaches grandchildren through a live parent, and catches a child started during the walk', async () => {
    const os = hung();
    os.add(9420, 9412, chrome('utility'));
    // 9413 started a child before its own PID was 9413's: not its child (PID reuse).
    os.add(9421, 9413, 'other.exe', { createdUs: os.launchedAtMs * 1_000 + 500 });
    os.onWalkRound((round) => {
      // Started by the browser before it died, after the first snapshot.
      if (round === 0) os.add(9430, 9400, chrome('renderer'));
    });
    const result = await killWindowsBrowserTree(os.options());
    expect(result).toMatchObject({ mode: 'walked', remaining: [] });
    expect(os.terminated).toEqual([9400, 9412, 9413, 9420, 9430]);
    expect(os.procs.get(9421)?.alive).toBe(true);
  });

  it('reports what its last snapshot still shows, and what it may not end (P0-27j)', async () => {
    const os = hung();
    os.add(9414, 9400, chrome('renderer'), { refuse: 'Access is denied.' });
    const result = await killWindowsBrowserTree(os.options(500));
    expect(result).toMatchObject({
      mode: 'walked',
      remaining: [9414],
      terminateFailures: ['9414: Access is denied.'],
    });
    expect(os.runs).toEqual([]);
    expect(windowsKillOutcome(9400, result, 500).warning).toBe(
      'Browser 9400 did not shut down cleanly: browser processes were still alive 500 ms after the kill (PIDs 9414); could not end 9414: Access is denied..',
    );
  });

  it('does not count a walk that did not end the browser itself as a check (review nit)', async () => {
    // A browser whose creation time is before its window: the walk does not take it for ours,
    // so it does not end it, and it could start a child after the walk's last snapshot.
    const os = fakeWindows(dir);
    os.add(9400, 6520, `chrome.exe --user-data-dir=${dir}`, {
      createdUs: os.launchedAtMs * 1_000 - 3_600_000_000,
    });
    os.add(9412, 9400, chrome('renderer'));
    const result = await killWindowsBrowserTree(os.options());
    expect(result).toMatchObject({
      mode: 'listed',
      remaining: [],
      walkFailure: 'the tree walk did not end the browser (unverified)',
    });
    // The walk still ended the browser's child; the listing ran to check what it could not.
    expect(os.terminated).toEqual([9412]);
    expect(os.events).toEqual(['walk', 'killBrowser', 'run']);
  });

  it('falls back to the profile listing when antivirus blocks the walk (review)', async () => {
    const amsi =
      'This script contains malicious content and has been blocked by your antivirus software.';
    const blocked = await runWindowsTreeKill(
      { browserPid: 9400, notBeforeUs: 0, notAfterUs: 1, waitMs: 0 },
      8_000,
      () => Promise.resolve({ stdout: '', stderr: amsi, error: 'exited with 1' }),
    );
    expect(blocked.failure).toContain(amsi);
    const os = fakeWindows(dir);
    os.browser.exited = true;
    os.add(9412, 9400, chrome('renderer'));
    const result = await killWindowsBrowserTree({
      ...os.options(),
      walkTree: () => Promise.resolve(blocked),
    });
    expect(result).toMatchObject({ mode: 'clean-exit', remaining: [] });
    expect(result.walkFailure).toContain('blocked by your antivirus software');
    expect(os.events).toEqual(['run', 'run 9412']);
    expect(windowsKillOutcome(9400, result, 900)).toEqual({ cleared: true });
  });

  it('asks the walk for a CIM snapshot when told to (PRISM_WINDOWS_PROCESS_SNAPSHOT=cim), then lists by profile (P0-27n)', async () => {
    const os = hung();
    // Not a child of the browser to the walk (another parent), but it names the profile: only
    // the listing finds it, as it would a child whose CIM creation time was an hour off.
    os.add(9420, 7777, chrome('utility'));
    const result = await killWindowsBrowserTree({ ...os.options(), forceCimSnapshot: true });
    expect(os.walks[0]?.req.forceCim).toBe(true);
    expect(result).toMatchObject({ mode: 'listed', remaining: [], walkSnapshot: 'cim' });
    expect(os.events).toEqual(['walk', 'killBrowser', 'run', 'run 9420']);
    expect(WINDOWS_SNAPSHOT_ENV).toBe('PRISM_WINDOWS_PROCESS_SNAPSHOT');

    // After a clean exit too.
    const clean = fakeWindows(dir);
    clean.browser.exited = true;
    clean.add(9430, 7777, chrome('gpu-process'));
    const after = await killWindowsBrowserTree({ ...clean.options(), forceCimSnapshot: true });
    expect(after).toMatchObject({ mode: 'clean-exit', remaining: [], walkSnapshot: 'cim' });
    expect(clean.events).toEqual(['walk after exit', 'run', 'run 9430']);
    expect(windowsKillOutcome(9400, after, 900)).toEqual({ cleared: true });

    // The native snapshot is trusted on its own: no listing.
    const native = hung();
    expect(await killWindowsBrowserTree(native.options())).toMatchObject({
      mode: 'walked',
      walkSnapshot: 'native',
    });
    expect(native.events).toEqual(['walk', 'killBrowser']);
  });

  it('reads the opt-out regardless of case and whitespace, and warns about other values (P0-27n)', () => {
    expect(windowsSnapshotOptOut('cim')).toEqual({ forceCim: true });
    expect(windowsSnapshotOptOut(' CIM\t')).toEqual({ forceCim: true });
    expect(windowsSnapshotOptOut('Cim')).toEqual({ forceCim: true });
    expect(windowsSnapshotOptOut(undefined)).toEqual({ forceCim: false });
    expect(windowsSnapshotOptOut('')).toEqual({ forceCim: false });
    expect(windowsSnapshotOptOut(' native ')).toEqual({ forceCim: false });
    const odd = windowsSnapshotOptOut('wmi');
    expect(odd.forceCim).toBe(false);
    expect(odd.warning).toBe(
      'PRISM_WINDOWS_PROCESS_SNAPSHOT="wmi" is not a known value (use cim, or native for the default); it is ignored and the native snapshot is used.',
    );
  });

  it('also lists by profile folder after a system clock step since the launch (review nit)', async () => {
    const os = hung();
    os.add(9420, 7777, chrome('utility'));
    // The fake's monotonic clock starts at 0 at the launch; the wall clock jumped 90 s ahead.
    const result = await killWindowsBrowserTree({
      ...os.options(),
      launchedAtMonotonicMs: 0,
      wallNow: () => os.launchedAtMs + os.time + 90_000,
    });
    expect(result).toMatchObject({ mode: 'listed', remaining: [], clockStepMs: 90_000 });
    expect(os.events).toEqual(['walk', 'killBrowser', 'run', 'run 9420']);

    const steady = hung();
    const fine = await killWindowsBrowserTree({
      ...steady.options(),
      launchedAtMonotonicMs: 0,
      wallNow: () => steady.launchedAtMs + steady.time + WINDOWS_CLOCK_STEP_MS - 1,
    });
    expect(fine.mode).toBe('walked');
    expect(steady.runs).toEqual([]);
  });

  it('after a successful walk, does not reach orphans of other parents unless diagnosing (documented limit)', async () => {
    const quiet = fakeWindows(dir);
    quiet.add(9400, 6520, `chrome.exe --user-data-dir=${dir}`);
    quiet.add(9412, 7777, chrome('utility'));
    const result = await killWindowsBrowserTree(quiet.options());
    expect(result).toMatchObject({ mode: 'walked', remaining: [] });
    expect(quiet.procs.get(9412)?.alive).toBe(true);

    const debug = fakeWindows(dir);
    debug.add(9400, 6520, `chrome.exe --user-data-dir=${dir}`);
    debug.add(9412, 7777, chrome('utility'));
    const diagnosed = await killWindowsBrowserTree({ ...debug.options(), diagnoseCleanExit: true });
    expect(diagnosed).toMatchObject({ mode: 'listed', remaining: [] });
    expect(debug.events).toEqual(['walk', 'killBrowser', 'run', 'run 9412']);
    expect(debug.procs.get(9412)?.alive).toBe(false);
    // Diagnosing may wait out a cold PowerShell start.
    expect(debug.runs[0]?.timeoutMs).toBe(WINDOWS_FIRST_LIST_TIMEOUT_MS);
  });

  it('when the walk fails, lists and ends the children, each checked against the listing', async () => {
    const os = hung();
    os.walkFails('exited with 128');
    const result = await killWindowsBrowserTree(os.options());
    expect(result).toMatchObject({
      mode: 'listed',
      remaining: [],
      walkFailure: 'exited with 128',
    });
    expect(os.events).toEqual(['walk', 'killBrowser', 'run', 'run 9412,9413']);
    expect(os.browser.killedByHandle).toBe(1);
    expect(os.procs.get(9412)?.alive).toBe(false);
    expect(os.procs.get(9413)?.alive).toBe(false);
    // Within the forced-close budget, not the 20 s a cold start may need.
    expect(os.runs[0]?.timeoutMs).toBe(WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS);
    expect(windowsKillOutcome(9400, result, os.time)).toEqual({ cleared: true });
  });

  it('says so when the walk and the listing both fail, and still ends the browser through its handle', async () => {
    const os = hung();
    os.walkFails('exited with 255');
    os.failListings();
    const result = await killWindowsBrowserTree(os.options());
    expect(result).toMatchObject({
      mode: 'list-failed',
      remaining: [],
      walkFailure: 'exited with 255',
    });
    expect(os.browser.killedByHandle).toBe(1);
    expect(windowsKillOutcome(9400, result, 900).warning).toMatch(
      /so they were not checked \(the tree walk failed too \(exited with 255\)\); the browser process itself exited\.$/,
    );
  });

  it('ends what the walk cannot reach, checking each against the listing, then lists again', async () => {
    const os = withOrphan();
    const result = await killWindowsBrowserTree(os.options());
    expect(result).toMatchObject({ mode: 'listed', remaining: [] });
    expect(os.events).toEqual(['walk', 'killBrowser', 'run', 'run 9412']);
    // The kill carries the creation time the listing showed.
    expect(os.runs[1]?.targets).toEqual([
      {
        pid: 9412,
        ppid: 7777,
        createdUs: os.procs.get(9412)?.createdUs,
        commandLine: chrome('utility'),
      },
    ]);
    expect(os.runs[1]?.timeoutMs).toBeLessThanOrEqual(WINDOWS_LIST_TIMEOUT_MS + 2_000);
    expect(os.reports[1]).toEqual([{ pid: 9412, status: 'exited' }]);
    expect(os.procs.get(77)?.alive).toBe(true);
  });

  it('never ends a process that got a listed PID after the listing (review B2)', async () => {
    const os = withOrphan();
    os.onRun((n) => {
      if (n === 2) {
        // 9412 exited after the listing and Windows gave its PID to notepad.
        os.procs.delete(9412);
        os.add(9412, 500, 'notepad.exe');
      }
    });
    const result = await killWindowsBrowserTree(os.options());
    expect(os.reports[1]).toEqual([{ pid: 9412, status: 'reused' }]);
    expect(os.terminated).not.toContain(9412);
    expect(os.procs.get(9412)).toMatchObject({ commandLine: 'notepad.exe', alive: true });
    expect(result).toMatchObject({ mode: 'listed', remaining: [] });
  });

  it('catches a child started between the listing and the kill', async () => {
    const os = withOrphan();
    os.onRun((n) => {
      // Started after the first listing, before the kill reached its parent.
      if (n === 2) os.add(9450, 9412, chrome('utility'));
    });
    expect(await killWindowsBrowserTree(os.options())).toMatchObject({ remaining: [] });
    expect(os.events.slice(2)).toEqual(['run', 'run 9412', 'run 9450']);
    expect(os.procs.get(9450)?.alive).toBe(false);
  });

  it('gives up after two kill runs and reports what the last listing showed', async () => {
    const os = withOrphan({ immortal: true });
    const options = os.options(3_000);
    const result = await killWindowsBrowserTree(options);
    expect(result).toMatchObject({ mode: 'listed', remaining: [9412] });
    expect(os.events.slice(2)).toEqual(['run', 'run 9412', 'run 9412']);
    expect(windowsKillOutcome(9400, result, 3_012).warning).toBe(
      'Browser 9400 did not shut down cleanly: browser processes were still alive 3012 ms after the kill (PIDs 9412); the tree walk failed (exited with 255).',
    );
  });

  it('reports a process it may not end (access denied)', async () => {
    const os = withOrphan({ refuse: 'Access is denied.' });
    const result = await killWindowsBrowserTree(os.options(500));
    expect(result).toMatchObject({
      mode: 'listed',
      remaining: [9412],
      terminateFailures: ['9412: Access is denied.'],
    });
    expect(windowsKillOutcome(9400, result, 500).warning).toMatch(
      /\(PIDs 9412\); could not end 9412: Access is denied\.; the tree walk failed \(exited with 255\)\.$/,
    );
  });

  it('does not end a process without a creation time, and reports it (review nit)', async () => {
    const os = withOrphan({ createdUs: 0 });
    const result = await killWindowsBrowserTree(os.options());
    expect(os.events).toEqual(['walk', 'killBrowser', 'run']);
    expect(result).toMatchObject({
      remaining: [9412],
      terminateFailures: ['9412: no creation time, so not ended'],
    });
  });

  it('lists within the budget when PowerShell starts warm enough', async () => {
    const os = withOrphan();
    os.runsTake((n) => (n === 1 ? 6_000 : 700));
    const result = await killWindowsBrowserTree(os.options());
    expect(windowsKillOutcome(9400, result, os.time)).toEqual({ cleared: true });
    expect(os.time).toBeLessThanOrEqual(WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS);
  });

  it('gives up on a cold PowerShell start (14.4 s on CI) at the budget and says so (review S1)', async () => {
    const os = withOrphan();
    os.runsTake(() => 14_400);
    const options = os.options(3_000);
    const result = await killWindowsBrowserTree(options);
    expect(os.runs.map((r) => r.timeoutMs)).toEqual([WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS]);
    expect(result).toMatchObject({ mode: 'list-failed' });
    // The browser wait does not start over after the listing: one probe, then the verdict.
    expect(options.now()).toBeLessThanOrEqual(WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS + 50);
    expect(windowsKillOutcome(9400, result, options.now())).toMatchObject({ cleared: false });
  });

  it('starts no run after the budget, counted from before the walk, and caps each one (review S1)', async () => {
    const os = withOrphan({ immortal: true });
    os.walkTakes(WINDOWS_TREE_WALK_TIMEOUT_MS);
    os.runsTake(() => 2_000);
    const options = os.options(3_000);
    const result = await killWindowsBrowserTree(options);
    // 8 s budget - 5 s of walk = 3 s for the first run; then what is left, at most.
    expect(os.runs[0]?.timeoutMs).toBe(WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS - 5_000);
    for (const run of os.runs) {
      expect(run.at + run.timeoutMs).toBeLessThanOrEqual(WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS);
    }
    expect(options.now()).toBeLessThanOrEqual(WINDOWS_FORCED_CLOSE_LIST_BUDGET_MS + 50);
    expect(result.remaining).toEqual([9412]);
  });

  it('resolves within the walk + the wait bound when the walk works but the browser hangs (review S1)', async () => {
    const os = hung();
    os.walkTakes(WINDOWS_TREE_WALK_TIMEOUT_MS);
    os.browser.exitAfterProbes = Number.POSITIVE_INFINITY;
    const options = os.options(3_000);
    const result = await killWindowsBrowserTree(options);
    expect(result).toMatchObject({ mode: 'walked', remaining: [9400] });
    expect(os.runs).toEqual([]);
    expect(options.now()).toBeGreaterThanOrEqual(WINDOWS_TREE_WALK_TIMEOUT_MS + 3_000);
    expect(options.now()).toBeLessThanOrEqual(WINDOWS_TREE_WALK_TIMEOUT_MS + 3_050);
    expect(windowsKillOutcome(9400, result, options.now()).warning).toMatch(
      /still alive 8\d{3} ms after the kill \(PIDs 9400\)\.$/,
    );
  });

  it('when a later listing fails, trusts only the kills it saw exit', async () => {
    const os = withOrphan();
    os.add(9413, 7777, chrome('utility'), { immortal: true });
    os.onRun((n) => {
      if (n === 2) os.failListings();
    });
    const result = await killWindowsBrowserTree(os.options());
    expect(os.reports[1]).toEqual([
      { pid: 9412, status: 'exited' },
      { pid: 9413, status: 'alive' },
    ]);
    expect(result).toMatchObject({ mode: 'listed', remaining: [9413] });

    const ok = withOrphan();
    ok.onRun((n) => {
      if (n === 2) ok.failListings();
    });
    const exitedOnly = await killWindowsBrowserTree(ok.options());
    expect(exitedOnly.remaining).toEqual([]);
    // Not confirmed by a listing, so not cleared.
    expect(windowsKillOutcome(9400, exitedOnly, 900)).toEqual({
      cleared: false,
      warning:
        'Browser 9400 did not shut down cleanly: what was ended exited, but no listing confirmed that nothing else was left (Windows PowerShell (Get-CimInstance Win32_Process) exited with 1, after 0 ms); the tree walk failed (exited with 255).',
    });
  });

  it('reports the browser as left when its handle never signals exit', async () => {
    const os = fakeWindows(dir);
    os.browser.exitAfterProbes = Number.POSITIVE_INFINITY;
    const options = os.options(100);
    expect(await killWindowsBrowserTree(options)).toMatchObject({
      mode: 'walked',
      remaining: [9400],
    });
    expect(options.now()).toBeLessThan(200);
    // Pending I/O got a chance to deliver the exit event before that verdict.
    expect(os.yields).toBe(1);
  });

  it('sees an exit event that was queued when the bound ran out (PR #61: "still runs")', async () => {
    const os = fakeWindows(dir);
    os.add(9400, 6520, `chrome.exe --user-data-dir=${dir}`);
    os.browser.exitOnYield = true;
    expect(await killWindowsBrowserTree(os.options(100))).toMatchObject({ remaining: [] });
    expect(os.yields).toBe(1);
  });

  it('does not let a blocked event loop use up the bound before Node sees the browser exit', async () => {
    // Windows CI once reported "still alive 7170 ms" against a 3 s bound: the event loop was
    // blocked for about 4 s, and on the real clock the wait gave up after one or two polls.
    const os = fakeWindows(dir);
    os.add(9400, 6520, `chrome.exe --user-data-dir=${dir}`);
    os.browser.exitAfterProbes = 5;
    os.stallSleeps((n) => (n === 1 ? 4_000 : 0));
    const result = await killWindowsBrowserTree(os.options(3_000));
    expect(result.remaining).toEqual([]);
    expect(result.stalledMs).toBeGreaterThan(3_000);
    expect(windowsKillOutcome(9400, result, os.time)).toEqual({ cleared: true });
  });

  it('still resolves by bound + 5 s when the event loop is blocked at every poll', async () => {
    const os = fakeWindows(dir);
    os.browser.exitAfterProbes = Number.POSITIVE_INFINITY;
    os.stallSleeps(() => 4_000);
    const options = os.options(3_000);
    const result = await killWindowsBrowserTree(options);
    expect(result.remaining).toEqual([9400]);
    expect(options.now()).toBeGreaterThanOrEqual(3_000);
    expect(options.now()).toBeLessThanOrEqual(3_000 + MAX_STALL_CREDIT_MS + 4_100);
    expect(windowsKillOutcome(9400, result, options.now()).warning).toMatch(
      /still alive \d+ ms after the kill \(the event loop was blocked for 5000 ms of that, which did not count against the wait bound\) \(PIDs 9400\)\.$/,
    );
  });

  it('reports a hung browser that never exits when the walk and the listing fail too', async () => {
    const os = fakeWindows(dir);
    os.browser.exitAfterProbes = Number.POSITIVE_INFINITY;
    os.walkFails('exited with 1');
    os.failListings();
    const options = os.options(3_000);
    const result = await killWindowsBrowserTree(options);
    expect(result).toMatchObject({ mode: 'list-failed', remaining: [9400] });
    expect(options.now()).toBeGreaterThanOrEqual(3_000);
    expect(options.now()).toBeLessThan(3_100);
    expect(windowsKillOutcome(9400, result, 3_001).warning).toMatch(
      /could not be listed \(Windows PowerShell .*exited with 1, after 0 ms\), so they were not checked \(.*\); the browser process itself was still alive 3001 ms after the kill\.$/,
    );
  });
});

describe('endWindowsBrowsersAtExit', () => {
  it('ends every live browser in one blocking walk, then each through its handle (review)', () => {
    const calls: { req: WindowsTreeWalkRequest; timeoutMs: number }[] = [];
    const killed: number[] = [];
    const browser = (pid: number | undefined, running: boolean, launchedAtMs: number) => ({
      pid,
      running,
      launchedAtMs,
      kill: () => killed.push(pid ?? -1),
    });
    const why = endWindowsBrowsersAtExit(
      [browser(9400, true, 100_000), browser(9500, false, 100_500), browser(9600, true, 101_000)],
      (req, timeoutMs) => {
        calls.push({ req, timeoutMs });
        return { killed: [], remaining: [], elapsedMs: 600 };
      },
    );
    expect(why).toBeUndefined();
    expect(calls).toEqual([
      {
        req: {
          browserPid: 9400,
          notBeforeUs: (100_000 - WINDOWS_CLOCK_SLACK_MS) * 1_000,
          waitMs: 0,
          others: [{ pid: 9600, notBeforeUs: (101_000 - WINDOWS_CLOCK_SLACK_MS) * 1_000 }],
        },
        timeoutMs: WINDOWS_TREE_WALK_TIMEOUT_MS,
      },
    ]);
    expect(killed).toEqual([9400, 9600]);

    expect(
      endWindowsBrowsersAtExit([browser(9400, true, 1)], () => ({
        killed: [],
        remaining: [],
        elapsedMs: 5_000,
        failure: 'the tree walk (Windows PowerShell) timed out after 5000 ms',
      })),
    ).toBe(
      'the tree walk (Windows PowerShell) timed out after 5000 ms, so only the browser processes themselves were killed',
    );
    let walked = false;
    expect(
      endWindowsBrowsersAtExit([browser(9400, false, 1)], () => {
        walked = true;
        return { killed: [], remaining: [], elapsedMs: 0 };
      }),
    ).toBeUndefined();
    expect(walked).toBe(false);
  });

  it('also walks what is left of browsers that exited on their own, bounded by their exit (P0-27n)', () => {
    const calls: WindowsTreeWalkRequest[] = [];
    const killed: number[] = [];
    const walk = (req: WindowsTreeWalkRequest) => {
      calls.push(req);
      return { killed: [], remaining: [], elapsedMs: 600 };
    };
    const exited = (pid: number, launchedAtMs: number, exitSeenAtMs: number | undefined) => ({
      pid,
      running: false,
      launchedAtMs,
      ...(exitSeenAtMs === undefined ? {} : { exitSeenAtMs }),
      kill: () => killed.push(pid),
    });
    const running = (pid: number, launchedAtMs: number) => ({
      pid,
      running: true,
      launchedAtMs,
      kill: () => killed.push(pid),
    });
    endWindowsBrowsersAtExit(
      [
        exited(9300, 90_000, 95_000),
        running(9400, 100_000),
        // Its PID now belongs to the running browser 9400: skipped.
        exited(9400, 80_000, 85_000),
        // Not seen to exit: no upper bound to walk by, so skipped.
        exited(9500, 70_000, undefined),
      ],
      walk,
      false,
    );
    expect(calls).toEqual([
      {
        browserPid: 9400,
        notBeforeUs: (100_000 - WINDOWS_CLOCK_SLACK_MS) * 1_000,
        waitMs: 0,
        others: [
          {
            pid: 9300,
            notBeforeUs: (90_000 - WINDOWS_CLOCK_SLACK_MS) * 1_000,
            notAfterUs: (95_000 + WINDOWS_CLOCK_SLACK_MS) * 1_000,
          },
        ],
      },
    ]);
    // Only running browsers are ended through their handles.
    expect(killed).toEqual([9400]);

    // Only an exited one, with the opt-out: it is the walk's first browser, with its bound.
    calls.length = 0;
    endWindowsBrowsersAtExit(
      [exited(9300, 90_000, 95_000), exited(9300, 90_000, 96_000)],
      walk,
      true,
    );
    expect(calls).toEqual([
      {
        browserPid: 9300,
        notBeforeUs: (90_000 - WINDOWS_CLOCK_SLACK_MS) * 1_000,
        notAfterUs: (95_000 + WINDOWS_CLOCK_SLACK_MS) * 1_000,
        waitMs: 0,
        forceCim: true,
      },
    ]);
    expect(killed).toEqual([9400]);
  });
});

describe('windowsKillOutcome', () => {
  it('is cleared when nothing was left and a walk or a listing said so', () => {
    expect(
      windowsKillOutcome(9400, { mode: 'clean-exit', remaining: [], stalledMs: 0 }, 0),
    ).toEqual({ cleared: true });
    // A clean exit whose listing failed: its children were not checked (P0-27m).
    expect(
      windowsKillOutcome(
        9400,
        { mode: 'clean-exit', remaining: [], listFailure: 'timed out', stalledMs: 0 },
        0,
      ),
    ).toEqual({
      cleared: false,
      warning:
        'Browser 9400 did not shut down cleanly: the browser process exited on its own, but its other processes could not be listed (timed out), so they were not checked.',
    });
    expect(windowsKillOutcome(9400, { mode: 'listed', remaining: [], stalledMs: 0 }, 12)).toEqual({
      cleared: true,
    });
    // The walk's last snapshot showed nothing: no listing needed.
    expect(windowsKillOutcome(9400, { mode: 'walked', remaining: [], stalledMs: 0 }, 9)).toEqual({
      cleared: true,
    });
    expect(
      windowsKillOutcome(9400, { mode: 'walked', remaining: [9400], stalledMs: 0 }, 3004),
    ).toEqual({
      cleared: false,
      warning:
        'Browser 9400 did not shut down cleanly: browser processes were still alive 3004 ms after the kill (PIDs 9400).',
    });
    expect(
      windowsKillOutcome(9400, { mode: 'listed', remaining: [9412, 9420], stalledMs: 0 }, 3012.4),
    ).toEqual({
      cleared: false,
      warning:
        'Browser 9400 did not shut down cleanly: browser processes were still alive 3012 ms after the kill (PIDs 9412, 9420).',
    });
    const unlisted = windowsKillOutcome(
      9400,
      { mode: 'list-failed', remaining: [], listFailure: 'timed out', stalledMs: 0 },
      40,
    );
    expect(unlisted).toEqual({
      cleared: false,
      warning:
        'Browser 9400 did not shut down cleanly: its processes could not be listed (timed out), so they were not checked (the tree walk, run while the browser was alive, ended its children); the browser process itself exited.',
    });
  });
});

describe('windowsTeardownReport', () => {
  it('names the path, what was left and why, and how long it took', () => {
    expect(windowsTeardownReport({ mode: 'clean-exit', remaining: [], stalledMs: 0 }, 640.2)).toBe(
      'mode clean-exit, remaining none, in 640 ms',
    );
    expect(
      windowsTeardownReport(
        {
          mode: 'listed',
          remaining: [9412],
          walkFailure: 'exited with 128',
          terminateFailures: ['9412: Access is denied.'],
          stalledMs: 1200,
        },
        3012,
      ),
    ).toBe(
      'mode listed, remaining 9412, walkFailure exited with 128, terminateFailures 9412: Access is denied., in 3012 ms (1200 ms stalled)',
    );
  });
});

describe('windowsCleanExitReport', () => {
  it('describes what the clean-exit check found, and nothing when it did not look', () => {
    const base = { mode: 'clean-exit', remaining: [], stalledMs: 0 } as const;
    expect(windowsCleanExitReport(9400, base, 0)).toBeUndefined();
    expect(windowsCleanExitReport(9400, { ...base, mode: 'listed' }, 0)).toBeUndefined();
    expect(windowsCleanExitReport(9400, { ...base, leftovers: [] }, 812.3)).toBe(
      'Browser 9400 exited on its own; no process named its profile afterwards (checked in 812 ms).',
    );
    expect(
      windowsCleanExitReport(
        9400,
        {
          ...base,
          leftovers: [
            {
              pid: 9430,
              ppid: 9400,
              createdUs: 1,
              commandLine: 'chrome.exe --type=crashpad-handler',
            },
          ],
        },
        900,
      ),
    ).toBe(
      'Browser 9400 exited on its own; 1 processes still named its profile afterwards and were ended (900 ms; still alive: none): 9430 chrome.exe --type=crashpad-handler',
    );
    expect(windowsCleanExitReport(9400, { ...base, listFailure: 'timed out' }, 0)).toBe(
      'Browser 9400 exited on its own; could not check for leftover processes: timed out.',
    );
  });
});

/** The browser for the real-Chrome Windows teardown tests; CI requires one (chromium.integration). */
const chromePath = process.platform === 'win32' ? findChromium().path : undefined;
const LAUNCH_ARGS = ['--no-proxy-server'];

describe.runIf(process.platform === 'win32')('Windows teardown (real processes)', () => {
  // Stand-ins for Chrome: a "browser" that names its profile on its command line and starts
  // two children that name it too. Children are started detached so libuv's kill-on-close job
  // does not take them down with their parent, and end by themselves after 2 minutes, so a
  // failed run leaks nothing for long.
  const childCode = 'setTimeout(() => {}, 120000)';
  const browserCode = (stay: boolean) => `
    const { spawn } = require('node:child_process');
    const dirArg = process.argv[process.argv.length - 1];
    const pids = [0, 1].map(() => spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}, '--', dirArg], {
      detached: true, stdio: 'ignore', windowsHide: true,
    }).pid);
    process.stdout.write(JSON.stringify(pids) + '\\n', () => { ${stay ? 'setTimeout(() => {}, 120000);' : 'process.exit(0);'} });
  `;
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** A listing with a generous timeout; logs how long it took and why it failed. */
  const list = async (label: string, timeoutMs = 30_000): Promise<WindowsListing> => {
    const listing = await listWindowsProcesses({ timeoutMs });
    console.log(
      `[launcher] Windows listing (${label}): ${listing.failure ?? `${String(listing.processes.length)} processes`} in ${String(listing.elapsedMs)} ms`,
    );
    return listing;
  };
  // Warm-up, part of setup (as in chromium.integration.test.ts, P0-27): the run's first
  // Get-CimInstance query starts Windows' WMI provider host, which took ~10 s on an idle runner
  // and more than 30 s on a loaded one (PR #71's run, P0-27l). Paid here, under setup's own
  // budget, the tests' listings run warm and keep their 30 s bound. Logged, so CI shows the cost;
  // not asserted, since a failure here leaves each test to report its own listing.
  beforeAll(async () => {
    await list('warm-up', 110_000);
  }, 120_000);

  /** Starts the stand-in browser; resolves with it and its children's PIDs once both run. */
  const startBrowser = async (dir: string, stay: boolean) => {
    const launchedAtMs = Date.now();
    const browser = spawn(
      process.execPath,
      ['-e', browserCode(stay), '--', `--user-data-dir=${dir}`],
      { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true },
    );
    let seenMs: number | undefined;
    const exited = new Promise((resolve) =>
      browser.once('exit', () => {
        seenMs = Date.now();
        resolve(undefined);
      }),
    );
    const children = await new Promise<number[]>((resolve, reject) => {
      let out = '';
      browser.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
        if (out.includes('\n')) resolve(JSON.parse(out) as number[]);
      });
      browser.once('error', reject);
    });
    expect(children.every(alive)).toBe(true);
    return { browser, exited, children, launchedAtMs, exitSeenAtMs: () => seenMs };
  };
  /** Ends what a fresh listing still shows under this profile, checked like the teardown. */
  const cleanUp = async (dir: string) => {
    const last = await list('cleanup');
    const targets = windowsBrowserTreeRows(last.processes ?? [], dir);
    if (targets.length > 0) {
      await runWindowsProcessScript({ targets, waitMs: 2_000, list: false, timeoutMs: 30_000 });
    }
    await rm(dir, { recursive: true, force: true });
  };

  it('finds and ends the orphans of an exited browser by their profile folder', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prism-chromium-'));
    try {
      const { browser, exited, children, launchedAtMs } = await startBrowser(dir, false);
      await exited;

      const before = await list('before');
      expect(before.failure).toBeUndefined();
      expect(windowsBrowserTree(before.processes ?? [], dir).sort()).toEqual([...children].sort());

      const started = performance.now();
      const result = await killWindowsBrowserTree({
        browserPid: browser.pid ?? -1,
        userDataDir: dir,
        browserExited: () => true,
        killBrowser: () => undefined,
        launchedAtMs,
        diagnoseCleanExit: true,
        timeoutMs: 3_000,
      });
      console.log(
        `[launcher] ${String(windowsCleanExitReport(browser.pid ?? -1, result, performance.now() - started))}`,
      );
      expect(result.mode).toBe('clean-exit');
      expect(result.leftovers?.map((row) => row.pid).sort()).toEqual([...children].sort());
      expect(result.remaining).toEqual([]);
      const after = await list('after');
      expect(windowsBrowserTree(after.processes ?? [], dir)).toEqual([]);
    } finally {
      await cleanUp(dir);
    }
  }, 120_000);

  it('checks a clean exit without being asked: ends what is left, then reports cleared (P0-27m)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prism-chromium-'));
    try {
      const { browser, exited, children, launchedAtMs, exitSeenAtMs } = await startBrowser(
        dir,
        false,
      );
      await exited;
      expect(children.every(alive)).toBe(true);
      const started = performance.now();
      const result = await killWindowsBrowserTree({
        browserPid: browser.pid ?? -1,
        userDataDir: dir,
        browserExited: () => true,
        killBrowser: () => undefined,
        launchedAtMs,
        exitSeenAtMs,
        timeoutMs: 3_000,
        // Real PowerShell may start cold on a busy runner; the budget is under test in the
        // fake-Windows tests, not here.
        listBudgetMs: 60_000,
      });
      const elapsedMs = Math.round(performance.now() - started);
      console.log(
        `[launcher] clean exit, checked: ${JSON.stringify(result)} in ${String(elapsedMs)} ms`,
      );
      // Found by the native snapshot's walk, not by a listing (P0-27j).
      expect(result).toMatchObject({ mode: 'clean-exit', remaining: [], walkSnapshot: 'native' });
      expect(result.walkFailure).toBeUndefined();
      expect(windowsKillOutcome(browser.pid ?? -1, result, elapsedMs)).toEqual({ cleared: true });
      expect(children.some(alive)).toBe(false);
      const after = await list('after a checked clean exit');
      expect(windowsBrowserTree(after.processes ?? [], dir)).toEqual([]);
    } finally {
      await cleanUp(dir);
    }
  }, 120_000);

  it('ends a hung browser and its children: with the tree walk alone, or by listing when it fails (P0-27j)', async () => {
    for (const walkFails of [false, true]) {
      const dir = await mkdtemp(join(tmpdir(), 'prism-chromium-'));
      try {
        const { browser, children, launchedAtMs } = await startBrowser(dir, true);
        const started = performance.now();
        const result = await killWindowsBrowserTree({
          browserPid: browser.pid ?? -1,
          userDataDir: dir,
          browserExited: () => browser.exitCode !== null || browser.signalCode !== null,
          killBrowser: () => browser.kill(),
          launchedAtMs,
          timeoutMs: 3_000,
          // Real PowerShell may start cold on a busy runner; the budget is what is under test
          // in the fake-Windows tests, not here.
          listBudgetMs: 60_000,
          // A walk that ends nothing, so only the listing can reach the children.
          ...(walkFails
            ? {
                walkTreeBlocking: () => ({
                  killed: [],
                  remaining: [],
                  elapsedMs: 0,
                  failure: 'turned off by the test',
                }),
              }
            : {}),
        });
        const elapsedMs = Math.round(performance.now() - started);
        console.log(
          `[launcher] hung browser (walk ${walkFails ? 'fails' : 'works'}): ${JSON.stringify(result)} in ${String(elapsedMs)} ms`,
        );
        expect(result.mode).toBe(walkFails ? 'listed' : 'walked');
        if (!walkFails) expect(result.walkSnapshot).toBe('native');
        expect(result.remaining).toEqual([]);
        // The walk alone: one PowerShell run, well inside the forced-close bound.
        if (!walkFails) expect(elapsedMs).toBeLessThan(WINDOWS_TREE_WALK_TIMEOUT_MS + 3_000);
        const after = await list(`after a hung browser, walk ${walkFails ? 'failed' : 'worked'}`);
        expect(windowsBrowserTree(after.processes ?? [], dir)).toEqual([]);
        expect(children.some(alive)).toBe(false);
      } finally {
        await cleanUp(dir);
      }
    }
  }, 120_000);

  /** Runs a script with Windows PowerShell, as the teardown does. */
  const powershell = (script: string) =>
    runCommandAsync(
      `${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64'),
      ],
      30_000,
    );

  it('selects by creation time with the real Get-Tree (review B1)', async () => {
    const row = (pid: number, ppid: number, createdUs: number) => ({
      pid,
      ppid,
      createdUs,
      commandLine: undefined,
    });
    const script = windowsTreeSelectionScript(
      {
        browserPid: 9400,
        notBeforeUs: 1_000,
        notAfterUs: 5_000,
        waitMs: 0,
        others: [{ pid: 9500, notBeforeUs: 1_000 }],
      },
      [
        row(9400, 600, 1_000), // the browser itself
        row(101, 9400, 900), // created before the window: an earlier owner's
        row(102, 9400, 2_000), // the browser's
        row(103, 9400, 6_000), // created after the window: a later owner's
        row(104, 102, 2_500), // a child of a live child
        row(105, 102, 1_500), // older than its parent: its parent PID was reused
        row(106, 103, 7_000), // a child of a later owner's process
        row(107, 9400, 0), // no creation time
        row(108, 104, 3_000), // a grandchild of a live child
        row(201, 9500, 50), // before the second browser's window
        row(202, 9500, 9_999_999), // the second browser's (no upper bound)
        row(9500, 102, 3_000), // a browser is never taken as a child
      ],
    );
    const out = await powershell(script);
    console.log(`[launcher] Get-Tree on fixture rows: ${out.stdout.trim()} ${out.stderr.trim()}`);
    const line = out.stdout.split(/\r?\n/).find((l) => l.startsWith('S'));
    expect(line).toBeDefined();
    const picked = JSON.parse(line?.slice(1) ?? 'null') as number[] | number;
    expect((Array.isArray(picked) ? picked : [picked]).sort((a, b) => a - b)).toEqual([
      102, 104, 108, 202,
    ]);
  }, 60_000);

  it('ends nothing created after the upper bound, and ends the tree with a CIM snapshot when told to (review B1)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prism-chromium-'));
    try {
      const { browser, exited, children, launchedAtMs, exitSeenAtMs } = await startBrowser(
        dir,
        false,
      );
      await exited;
      const pid = browser.pid ?? -1;
      const listing = await list('children creation times');
      const created = windowsBrowserTreeRows(listing.processes ?? [], dir).map((r) => r.createdUs);
      expect(created).toHaveLength(2);
      // A window that ends before the children were created: to the walk they were started
      // by a later owner of the browser's PID.
      const before = await runWindowsTreeKill(
        {
          browserPid: pid,
          notBeforeUs: (launchedAtMs - 60_000) * 1_000,
          notAfterUs: Math.min(...created) - 1,
          waitMs: 500,
        },
        30_000,
      );
      console.log(
        `[launcher] walk with the upper bound before the children: ${JSON.stringify(before)}`,
      );
      expect(before).toMatchObject({ snapshot: 'native', killed: [], remaining: [] });
      expect(children.every(alive)).toBe(true);
      // The opt-out (PRISM_WINDOWS_PROCESS_SNAPSHOT=cim): same walk, read through CIM.
      const cim = await runWindowsTreeKill(
        {
          browserPid: pid,
          notBeforeUs: (launchedAtMs - WINDOWS_CLOCK_SLACK_MS) * 1_000,
          notAfterUs: ((exitSeenAtMs() ?? Date.now()) + WINDOWS_CLOCK_SLACK_MS) * 1_000,
          waitMs: 2_000,
          forceCim: true,
        },
        30_000,
      );
      console.log(`[launcher] walk with a CIM snapshot: ${JSON.stringify(cim)}`);
      // No emitted P/Invoke: .NET Framework's own declarations open the processes (P0-27n).
      expect(cim).toMatchObject({ snapshot: 'cim', handles: 'framework', remaining: [] });
      expect(cim.killed.map((k) => k.pid).sort()).toEqual([...children].sort());
      expect(children.some(alive)).toBe(false);
    } finally {
      await cleanUp(dir);
    }
  }, 120_000);

  it('walks under Constrained Language Mode, through CIM (review)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prism-chromium-'));
    try {
      const { browser, exited, children, launchedAtMs, exitSeenAtMs } = await startBrowser(
        dir,
        false,
      );
      await exited;
      const walk = windowsTreeKillScript({
        browserPid: browser.pid ?? -1,
        notBeforeUs: (launchedAtMs - WINDOWS_CLOCK_SLACK_MS) * 1_000,
        notAfterUs: ((exitSeenAtMs() ?? Date.now()) + WINDOWS_CLOCK_SLACK_MS) * 1_000,
        waitMs: 2_000,
      });
      expect(walk).not.toMatch(/^'@/m);
      const out = await powershell(
        [
          "$src = @'",
          walk,
          "'@",
          "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'",
          "'M' + $ExecutionContext.SessionState.LanguageMode",
          // Says which line CLM refused, if any (stderr is CLIXML, and cut to 2000 characters).
          "try { Invoke-Expression $src } catch { 'E' + $_.Exception.Message + ' @ ' + $_.ScriptStackTrace + ' @ ' + $_.InvocationInfo.PositionMessage }",
        ].join('\n'),
      );
      console.log(
        `[launcher] walk under CLM: ${out.stdout.trim()} | stderr: ${out.stderr
          .replace(/_x000D__x000A_/g, ' ')
          .replace(/<[^>]*>/g, '')
          .replace(/\s+/g, ' ')
          .trim()}`,
      );
      expect(out.stdout).toContain('MConstrainedLanguage');
      const result = parseWindowsTreeKillOutput(out.stdout);
      expect(result).toMatchObject({ snapshot: 'cim', handles: 'get-process', remaining: [] });
      expect(result?.killed.map((k) => k.pid).sort()).toEqual([...children].sort());
      expect(children.some(alive)).toBe(false);
    } finally {
      await cleanUp(dir);
    }
  }, 120_000);

  it('leaves alone processes created under the browser PID outside its window (P0-27j)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prism-chromium-'));
    try {
      const { browser, exited, children, launchedAtMs, exitSeenAtMs } = await startBrowser(
        dir,
        false,
      );
      await exited;
      const pid = browser.pid ?? -1;
      const seenMs = exitSeenAtMs() ?? Date.now();
      // As if the browser had been launched (in an hour) after its children were created: to
      // the walk they are what an earlier owner of the PID left running.
      const laterUs = (Date.now() + 3_600_000) * 1_000;
      const outside = await runWindowsTreeKill(
        { browserPid: pid, notBeforeUs: laterUs, notAfterUs: laterUs + 1, waitMs: 500 },
        30_000,
      );
      console.log(`[launcher] walk outside the window: ${JSON.stringify(outside)}`);
      expect(outside).toMatchObject({ snapshot: 'native', killed: [], remaining: [] });
      expect(children.every(alive)).toBe(true);
      // The real window: both are ended, and the last snapshot shows nothing left.
      const inside = await runWindowsTreeKill(
        {
          browserPid: pid,
          notBeforeUs: (launchedAtMs - WINDOWS_CLOCK_SLACK_MS) * 1_000,
          notAfterUs: (seenMs + WINDOWS_CLOCK_SLACK_MS) * 1_000,
          waitMs: 2_000,
        },
        30_000,
      );
      console.log(`[launcher] walk inside the window: ${JSON.stringify(inside)}`);
      expect(inside).toMatchObject({ snapshot: 'native', handles: 'native', remaining: [] });
      expect(inside.killed.map((k) => k.pid).sort()).toEqual([...children].sort());
      expect(inside.killed.every((k) => k.status === 'exited')).toBe(true);
      expect(children.some(alive)).toBe(false);
    } finally {
      await cleanUp(dir);
    }
  }, 120_000);

  it('keeps reporting what it ended when its wait has run out, natively and through CIM (P0-38)', async () => {
    for (const forceCim of [false, true]) {
      const dir = await mkdtemp(join(tmpdir(), 'prism-chromium-'));
      try {
        const { browser, exited, children, launchedAtMs, exitSeenAtMs } = await startBrowser(
          dir,
          false,
        );
        await exited;
        // No wait at all: the first pass ends both children and cannot see them exit. A later
        // pass that still sees one exiting must not open it again and report it gone, nor as
        // an error once it has left (main run #330, PR #108's Windows CI).
        const walk = await runWindowsTreeKill(
          {
            browserPid: browser.pid ?? -1,
            notBeforeUs: (launchedAtMs - WINDOWS_CLOCK_SLACK_MS) * 1_000,
            notAfterUs: ((exitSeenAtMs() ?? Date.now()) + WINDOWS_CLOCK_SLACK_MS) * 1_000,
            waitMs: 0,
            forceCim,
          },
          30_000,
        );
        console.log(
          `[launcher] walk without a wait (forceCim ${String(forceCim)}): ${JSON.stringify(walk)}`,
        );
        expect(walk.failure).toBeUndefined();
        expect(walk.snapshot).toBe(forceCim ? 'cim' : 'native');
        // Each was ended by the walk: `exited` once a snapshot no longer showed it, else
        // `alive` (ended, still exiting at the last snapshot, so still listed as remaining).
        expect(
          [...children].sort().map((pid) => walk.killed.find((k) => k.pid === pid)?.status),
        ).toEqual(
          [...children].sort().map((pid) => (walk.remaining.includes(pid) ? 'alive' : 'exited')),
        );
        expect(await waitUntilGone(() => children.some(alive), { timeoutMs: 10_000 })).toBe(true);
      } finally {
        await cleanUp(dir);
      }
    }
  }, 120_000);

  it('ends a process only when its creation time matches the listing (review B2)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prism-chromium-'));
    try {
      const { exited, children } = await startBrowser(dir, false);
      await exited;
      const listing = await list('creation times');
      const rows = windowsBrowserTreeRows(listing.processes ?? [], dir);
      expect(rows.map((row) => row.pid).sort()).toEqual([...children].sort());
      const [first] = rows;
      if (first === undefined) throw new Error('unreachable: two children were listed');
      // As if the PID now belonged to a process started a second later than the listed one.
      const wrong = await runWindowsProcessScript({
        targets: [{ pid: first.pid, createdUs: first.createdUs + 1_000_000 }],
        waitMs: 500,
        list: false,
        timeoutMs: 30_000,
      });
      expect(wrong.killed).toEqual([{ pid: first.pid, status: 'reused' }]);
      expect(alive(first.pid)).toBe(true);
      const right = await runWindowsProcessScript({
        targets: rows,
        waitMs: 2_000,
        list: true,
        timeoutMs: 30_000,
      });
      expect(right.failure).toBeUndefined();
      expect(right.handles).toBe('framework');
      expect(right.killed).toEqual(rows.map((row) => ({ pid: row.pid, status: 'exited' })));
      expect(windowsBrowserTree(right.processes ?? [], dir)).toEqual([]);
    } finally {
      await cleanUp(dir);
    }
  }, 120_000);

  // Real Chrome, not stand-ins (P0-27n): Chrome's children run sandboxed and keep exiting after
  // the browser has gone, which Get-Process reports as gone or exited too early. Covers
  // the CIM snapshot opt-out, Constrained Language Mode and the profile-listing fallback. In
  // this block, after the warm-up above, so no other WMI cold start or file competes with it.
  describe.runIf(chromePath !== undefined)('with real Chrome (P0-27n)', () => {
    /** Short label for a Chrome process: its `--type`, or `browser`/`other`. */
    const kind = (row: WindowsProcess): string =>
      /--type=([\w-]+)/.exec(row.commandLine ?? '')?.[1] ?? (row.commandLine ?? '?').slice(0, 40);

    const isRenderer = (row: WindowsProcess): boolean =>
      /--type=renderer\b/.test(row.commandLine ?? '');

    /** The process table, logged; throws when it cannot be read. */
    async function table(label: string, timeoutMs = 30_000): Promise<WindowsProcess[]> {
      const listing = await listWindowsProcesses({ timeoutMs });
      console.log(
        `[windows-teardown] listing (${label}): ${listing.failure ?? `${String(listing.processes.length)} processes`} in ${String(listing.elapsedMs)} ms`,
      );
      if (listing.processes === undefined)
        throw new Error(`could not list processes: ${listing.failure}`);
      return listing.processes;
    }

    /** What still names the profile, logged as `pid type` pairs. */
    async function leftovers(label: string, userDataDir: string): Promise<WindowsProcess[]> {
      const rows = windowsBrowserTreeRows(await table(label), userDataDir);
      console.log(
        `[windows-teardown] ${label}: ${String(rows.length)} processes still named the profile${rows.length === 0 ? '' : `: ${rows.map((r) => `${String(r.pid)} ${kind(r)}`).join(', ')}`}`,
      );
      return rows;
    }

    /** Whether a row is still running: same PID and creation time, with threads, in a fresh table. */
    function stillRunning(
      rows: readonly WindowsProcess[],
      now: readonly WindowsProcess[],
    ): number[] {
      return rows
        .filter((r) => now.some((n) => n.pid === r.pid && n.createdUs === r.createdUs))
        .map((r) => r.pid);
    }

    /** What {@link watchExits} saw of one process: its exit code and time, or still running. */
    interface WitnessedExit {
      readonly pid: number;
      /** Exit code, or `undefined` while it still ran when the witness stopped watching. */
      readonly code?: number;
      /** Exit time, µs since the Unix epoch. */
      readonly exitUs?: number;
    }

    /**
     * Opens each row (SYNCHRONIZE and PROCESS_QUERY_LIMITED_INFORMATION, creation time checked)
     * in a separate PowerShell, resolves `held` with the PIDs it holds, then waits up to
     * `watchMs` for them to exit and resolves `exits` with each one's exit code and time, once
     * that PowerShell has exited and so closed its handles. Holding a process open keeps its exit
     * code readable, whoever ends it; it has no threads once it has exited, so the walk's
     * snapshots skip it like any other exited process.
     */
    async function watchExits(
      rows: readonly WindowsProcess[],
      watchMs = 30_000,
    ): Promise<{ held: number[]; exits: Promise<WitnessedExit[]> }> {
      const script = [
        "$ErrorActionPreference = 'Stop'",
        "$ab = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object System.Reflection.AssemblyName 'PrismWitness'), [System.Reflection.Emit.AssemblyBuilderAccess]::Run)",
        "$tb = $ab.DefineDynamicModule('PrismWitness').DefineType('PrismWitness.Nt', [System.Reflection.TypeAttributes]'Public, Class, Abstract, Sealed')",
        '$L = [long].MakeByRefType()',
        'foreach ($f in @(',
        "  @('OpenProcess', [IntPtr], [Type[]]@([int], [bool], [int])),",
        "  @('GetProcessTimes', [bool], [Type[]]@([IntPtr], $L, $L, $L, $L)),",
        "  @('GetExitCodeProcess', [bool], [Type[]]@([IntPtr], [int].MakeByRefType())),",
        "  @('WaitForSingleObject', [int], [Type[]]@([IntPtr], [int])),",
        "  @('CloseHandle', [bool], [Type[]]@([IntPtr])))) {",
        "  $m = $tb.DefinePInvokeMethod($f[0], 'kernel32.dll', [System.Reflection.MethodAttributes]'Public, Static, PinvokeImpl', [System.Reflection.CallingConventions]::Standard, $f[1], $f[2], [System.Runtime.InteropServices.CallingConvention]::Winapi, [System.Runtime.InteropServices.CharSet]::Unicode)",
        '  $m.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)',
        '}',
        '$nt = $tb.CreateType()',
        'function Get-Us($ft) { $v = $ft - 116444736000000000; [long](($v - ($v % 10)) / 10) }',
        `$rows = @(${rows.map((r) => `@{ p = [int]${String(r.pid)}; t = [long]${String(r.createdUs)} }`).join(', ')})`,
        '$hs = @{}',
        'foreach ($r in $rows) {',
        // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
        '  $h = $nt::OpenProcess(1052672, $false, $r.p)',
        '  if ($h -eq [IntPtr]::Zero) { continue }',
        '  $c = [long]0; $e = [long]0; $k = [long]0; $u = [long]0',
        '  $ok = $nt::GetProcessTimes($h, [ref]$c, [ref]$e, [ref]$k, [ref]$u)',
        '  if ($ok -and [math]::Abs((Get-Us $c) - $r.t) -le 1000) { $hs[$r.p] = $h } else { $null = $nt::CloseHandle($h) }',
        '}',
        "[Console]::Out.WriteLine('R' + (ConvertTo-Json -InputObject @($hs.Keys) -Compress))",
        '[Console]::Out.Flush()',
        `$end = (Get-Date).AddMilliseconds(${String(watchMs)})`,
        '$out = @()',
        'foreach ($p in @($hs.Keys)) {',
        '  $left = [int][math]::Max(0, ($end - (Get-Date)).TotalMilliseconds)',
        '  if ($nt::WaitForSingleObject($hs[$p], $left) -ne 0) { $out += @{ p = $p } }',
        '  else {',
        '    $code = [int]0; $null = $nt::GetExitCodeProcess($hs[$p], [ref]$code)',
        '    $c = [long]0; $e = [long]0; $k = [long]0; $u = [long]0',
        '    $null = $nt::GetProcessTimes($hs[$p], [ref]$c, [ref]$e, [ref]$k, [ref]$u)',
        '    $out += @{ p = $p; c = $code; x = (Get-Us $e) }',
        '  }',
        '  $null = $nt::CloseHandle($hs[$p])',
        '}',
        "[Console]::Out.WriteLine('X' + (ConvertTo-Json -InputObject @($out) -Compress))",
      ].join('\n');
      const ps = spawn(
        `${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(script, 'utf16le').toString('base64'),
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      let stdout = '';
      let stderr = '';
      ps.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
      ps.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
      const line = (tag: string): string | undefined =>
        stdout
          .split(/\r?\n/)
          .find((l) => l.startsWith(tag))
          ?.slice(1);
      const closed = new Promise<void>((resolve) => ps.once('close', () => resolve()));
      const held = await new Promise<number[]>((resolve, reject) => {
        const check = (): void => {
          const r = line('R');
          if (r !== undefined) resolve((JSON.parse(r) as number[]).map(Number));
        };
        ps.stdout.on('data', check);
        void closed.then(() => {
          check();
          reject(new Error(`the witness exited before it held anything: ${stdout} ${stderr}`));
        });
      });
      const exits: Promise<WitnessedExit[]> = closed.then(() => {
        const x = line('X');
        if (x === undefined) throw new Error(`the witness printed no exits: ${stdout} ${stderr}`);
        return (JSON.parse(x) as { p: number; c?: number; x?: number }[]).map((e) => ({
          pid: Number(e.p),
          ...(e.c === undefined ? {} : { code: e.c }),
          ...(e.x === undefined ? {} : { exitUs: e.x }),
        }));
      });
      // Awaited by the test; this only keeps a failed run from adding an unhandled rejection.
      exits.catch(() => undefined);
      return { held, exits };
    }

    /** Runs a script with Windows PowerShell under Constrained Language Mode. */
    async function underClm(script: string): Promise<string> {
      expect(script).not.toMatch(/^'@/m);
      const out = await runCommandAsync(
        `${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(
            [
              "$src = @'",
              script,
              "'@",
              "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'",
              "'M' + $ExecutionContext.SessionState.LanguageMode",
              "try { Invoke-Expression $src } catch { 'E' + $_.Exception.Message + ' @ ' + $_.ScriptStackTrace + ' @ ' + $_.InvocationInfo.PositionMessage }",
            ].join('\n'),
            'utf16le',
          ).toString('base64'),
        ],
        60_000,
      );
      const stdout = out.stdout.trim();
      console.log(
        `[windows-teardown] under CLM: ${stdout} | stderr: ${out.stderr
          .replace(/_x000D__x000A_/g, ' ')
          .replace(/<[^>]*>/g, '')
          .replace(/\s+/g, ' ')
          .trim()}`,
      );
      expect(stdout).toContain('MConstrainedLanguage');
      return out.stdout;
    }

    /**
     * Chrome flags that leave only renderers showing a live document (P0-38): the pages and
     * Chrome's own WebUI. Without them Chrome
     * also runs a spare renderer and its component extensions' service workers, and ends those
     * on its own while the browser lives: it replaces the spare, stops an idle worker, and ends
     * both kinds as soon as its network service is ended, which a walk of the live browser does
     * (seen on Linux: ending the network service ended the two extension renderers within
     * 100 ms; the page renderers stayed). A walk that reaches such a renderer after it exited
     * rightly reports it `gone` (main run #330).
     */
    const PAGE_RENDERERS_ONLY = [
      '--disable-component-extensions-with-background-pages',
      '--disable-features=SpareRendererForSitePerProcess',
    ];

    /** The renderers among `rows`, as `pid@createdUs`, sorted. */
    const rendererKeys = (rows: readonly WindowsProcess[]): string[] =>
      rows
        .filter(isRenderer)
        .map((r) => `${String(r.pid)}@${String(r.createdUs)}`)
        .sort();

    /**
     * Launches Chrome with a page, so a sandboxed renderer runs, and resolves once that
     * renderer is listed. The CDP connection stays open: closing it makes Chrome quit.
     *
     * With `pagesOnly`, Chrome runs no renderer that it ends on its own
     * ({@link PAGE_RENDERERS_ONLY}), and this resolves once two listings in a row show the same
     * renderers, no more of them than there are targets showing a document.
     */
    const launch = async (
      options: { pagesOnly?: boolean } = {},
    ): Promise<{
      browser: BrowserProcess;
      cdp: CdpConnection;
      launchedAtMs: number;
      children: WindowsProcess[];
    }> => {
      if (chromePath === undefined) throw new Error('unreachable: the suite needs a browser');
      const launchedAtMs = Date.now();
      const browser = await launchBrowserProcess({
        executablePath: chromePath,
        headless: true,
        args: options.pagesOnly === true ? [...LAUNCH_ARGS, ...PAGE_RENDERERS_ONLY] : LAUNCH_ARGS,
      });
      const cdp = new CdpConnection(browser.transport);
      await cdp.send('Browser.getVersion', {}, { signal: AbortSignal.timeout(30_000) });
      await cdp.send(
        'Target.createTarget',
        { url: 'data:text/html,<p>prism</p>' },
        { signal: AbortSignal.timeout(30_000) },
      );
      let children: WindowsProcess[] = [];
      let previous: string[] | undefined;
      for (let tries = 0; tries < 10; tries++) {
        children = windowsBrowserTreeRows(await table('launched'), browser.userDataDir).filter(
          (r) => r.pid !== browser.pid,
        );
        const keys = rendererKeys(children);
        if (keys.length > 0 && options.pagesOnly !== true) break;
        // Settled: the same renderers (PID and creation time) as the listing before.
        if (keys.length > 0 && previous?.join() === keys.join()) break;
        previous = keys;
      }
      console.log(
        `[windows-teardown] browser ${String(browser.pid)}: ${children.map((r) => `${String(r.pid)} ${kind(r)}`).join(', ')}`,
      );
      expect(children.some(isRenderer)).toBe(true);
      if (options.pagesOnly === true) {
        expect(rendererKeys(children)).toEqual(previous);
        const { targetInfos } = (await cdp.send(
          'Target.getTargets',
          {},
          { signal: AbortSignal.timeout(30_000) },
        )) as { targetInfos: { type: string; url: string }[] };
        // Targets that show a document: the pages, and Chrome's own WebUI (`browser_ui`, such
        // as the omnibox popup Chrome keeps loaded on Windows).
        const documents = targetInfos.filter((t) => t.type === 'page' || t.type === 'browser_ui');
        console.log(
          `[windows-teardown] targets: ${targetInfos.map((t) => `${t.type} ${t.url.slice(0, 40)}`).join(', ')}`,
        );
        // Every renderer shows a live document (Chrome may put two in one), so none of them
        // ends unless something ends it.
        expect(children.filter(isRenderer).length).toBeLessThanOrEqual(documents.length);
      }
      return { browser, cdp, launchedAtMs, children };
    };

    /** Ends the browser; the teardown itself must clear what is left. */
    const finish = async (browser: BrowserProcess, cdp: CdpConnection): Promise<void> => {
      const outcome = await browser.kill(0);
      cdp.close();
      console.log(`[windows-teardown] final kill(0): ${String(browser.teardownReport())}`);
      expect(outcome).toEqual({ cleared: true });
      expect(await leftovers('after the final kill', browser.userDataDir)).toEqual([]);
    };

    it('kill(0) with the CIM opt-out ends the tree, then lists by profile ( CIM , any case)', async () => {
      vi.stubEnv(WINDOWS_SNAPSHOT_ENV, ' CIM ');
      const { browser, cdp } = await launch();
      try {
        const outcome = await browser.kill(0);
        const report = String(browser.teardownReport());
        console.log(`[windows-teardown] kill(0), opt-out: ${report}`);
        expect(outcome).toEqual({ cleared: true });
        expect(report).toMatch(/^mode listed, remaining none,/);
        expect(report).toContain('walkSnapshot cim');
        expect(report).toContain('walkHandles framework');
        expect(await leftovers('after kill(0), opt-out', browser.userDataDir)).toEqual([]);
      } finally {
        cdp.close();
        await browser.kill(0);
      }
    }, 120_000);

    it('a clean close with the CIM opt-out ends what the browser left, then lists by profile', async () => {
      vi.stubEnv(WINDOWS_SNAPSHOT_ENV, 'cim');
      const { browser, cdp } = await launch();
      try {
        await cdp
          .send('Browser.close', {}, { signal: AbortSignal.timeout(10_000) })
          .catch(() => undefined);
        await browser.exited;
        const outcome = await browser.kill();
        const report = String(browser.teardownReport());
        console.log(`[windows-teardown] clean close, opt-out: ${report}`);
        expect(outcome).toEqual({ cleared: true });
        expect(report).toMatch(/^mode clean-exit, remaining none,/);
        expect(report).toContain('walkSnapshot cim');
        expect(await leftovers('after a clean close, opt-out', browser.userDataDir)).toEqual([]);
      } finally {
        cdp.close();
        await browser.kill(0);
      }
    }, 120_000);

    it(
      'the CIM walk ends a live browser’s sandboxed renderer through limited-rights handles',
      { timeout: 120_000 },
      async () => {
        const { browser, cdp, launchedAtMs, children } = await launch({ pagesOnly: true });
        try {
          // Evidence for the docs, logged, not asserted: whether Get-Process can open a live
          // sandboxed renderer with the full access `$p.Handle` asks for.
          const renderer = children.find(isRenderer);
          const probe = await runCommandAsync(
            `${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
            [
              '-NoLogo',
              '-NoProfile',
              '-NonInteractive',
              '-EncodedCommand',
              Buffer.from(
                `try { $p = Get-Process -Id ${String(renderer?.pid ?? 0)} -ErrorAction Stop; $null = $p.Handle; 'PROBE opened ' + $p.StartTime.ToFileTimeUtc() } catch { 'PROBE ' + $_.Exception.Message }`,
                'utf16le',
              ).toString('base64'),
            ],
            30_000,
          );
          console.log(
            `[windows-teardown] Get-Process on live renderer ${String(renderer?.pid)}: ${probe.stdout.trim()}`,
          );
          // What else ran before the walk, outside the browser's tree: none of it may be ended.
          const before = await table('before the CIM walk');
          const tree = windowsBrowserTreeRows(before, browser.userDataDir);
          const unrelated = before.filter(
            (r) =>
              r.pid !== browser.pid &&
              r.ppid !== browser.pid &&
              !children.some((c) => c.pid === r.pid) &&
              !tree.some((t) => t.pid === r.pid),
          );
          // A witness apart from the walk: it holds each child open from before the walk, so it
          // sees every exit and its code, which tells what the walk ended (its TerminateProcess
          // code) from what left on its own before the walk got to it.
          const witness = await watchExits(children);
          expect(witness.held.sort()).toEqual(children.map((c) => c.pid).sort());
          // An upper bound of now: the walk leaves the browser itself running, and each renderer
          // shows a live document (`pagesOnly`), so no renderer is expected to exit on its own.
          // (Its other children may: Chrome restarts its network service.)
          const walk = await runWindowsTreeKill(
            {
              browserPid: browser.pid ?? -1,
              notBeforeUs: (launchedAtMs - WINDOWS_CLOCK_SLACK_MS) * 1_000,
              notAfterUs: Date.now() * 1_000,
              waitMs: 2_000,
              forceCim: true,
            },
            60_000,
          );
          console.log(`[windows-teardown] CIM walk of a live browser: ${JSON.stringify(walk)}`);
          const exits = await witness.exits;
          console.log(`[windows-teardown] exits the witness saw: ${JSON.stringify(exits)}`);
          // The live browser itself is not looked at (an upper bound was given): `skipped`.
          expect(walk).toMatchObject({
            snapshot: 'cim',
            handles: 'framework',
            browser: 'skipped',
            remaining: [],
          });
          expect(walk.failure).toBeUndefined();
          expect(walk.killed.filter((k) => k.status.startsWith('error'))).toEqual([]);
          const firstSnapshotUs = walk.firstSnapshotUs ?? 0;
          expect(firstSnapshotUs).toBeGreaterThan(0);
          // Nothing of the browser is left: every child the listing showed has exited.
          expect(exits.filter((x) => x.code === undefined).map((x) => x.pid)).toEqual([]);
          // Each child is one the walk ended (`exited`, with the walk's exit code) or one that
          // left on its own (another exit code, Chrome's or its own): before the walk's first
          // snapshot, so the walk never saw it; before the walk opened it (`gone`); or as it did
          // (`exited`: TerminateProcess refuses a process already exiting). Anything else fails:
          // a child the walk did not report though it still ran at its first snapshot (missed), or
          // one with the walk's exit code reported `gone` (ended by the walk, which the report
          // hid, as on PR #108's Windows CI).
          const verdict = (pid: number): string => {
            const status = walk.killed.find((k) => k.pid === pid)?.status;
            const exit = exits.find((x) => x.pid === pid);
            const code = exit?.code;
            if (status === 'exited' && code === WINDOWS_KILL_EXIT_CODE) return 'ended by the walk';
            if (code !== undefined && code !== WINDOWS_KILL_EXIT_CODE) {
              if (status === 'gone' || status === 'exited') return 'left on its own';
              if (status === undefined && (exit?.exitUs ?? Infinity) < firstSnapshotUs) {
                return 'left on its own';
              }
            }
            return `walk said ${String(status)}, exit code ${String(code)}, exit at ${String(exit?.exitUs)} (first snapshot at ${String(firstSnapshotUs)})`;
          };
          const verdicts = children.map((c) => ({ pid: c.pid, kind: kind(c), is: verdict(c.pid) }));
          console.log(`[windows-teardown] verdicts: ${JSON.stringify(verdicts)}`);
          expect(
            verdicts.filter((v) => v.is !== 'ended by the walk' && v.is !== 'left on its own'),
          ).toEqual([]);
          // The walk itself ended a live sandboxed renderer through its limited-rights handle.
          expect(verdicts.some((v) => v.kind === 'renderer' && v.is === 'ended by the walk')).toBe(
            true,
          );
          // Nothing unrelated was ended: a PID the walk ended that another process had before
          // the walk must be a reuse, with that process still running.
          const after = await table('after the CIM walk');
          const hit = unrelated.filter((r) => walk.killed.some((k) => k.pid === r.pid));
          expect(stillRunning(hit, after)).toEqual(hit.map((r) => r.pid));
          expect(stillRunning(children, after)).toEqual([]);
        } finally {
          await finish(browser, cdp);
        }
      },
    );

    it('the P0-27e fallback ends a live browser’s sandboxed renderer through limited-rights handles', async () => {
      const { browser, cdp, children } = await launch();
      try {
        const run = await runWindowsProcessScript({
          targets: children,
          waitMs: 2_000,
          list: true,
          timeoutMs: 60_000,
        });
        console.log(
          `[windows-teardown] fallback on a live browser: handles ${String(run.handles)}, ${JSON.stringify(run.killed)}${run.failure === undefined ? '' : `, ${run.failure}`}`,
        );
        expect(run.failure).toBeUndefined();
        expect(run.handles).toBe('framework');
        // A spare renderer Chrome ended on its own meanwhile is `gone`; every other one was
        // opened and ended, and at least one.
        const renderers = children.filter(isRenderer);
        const statuses = renderers.map((r) => run.killed?.find((k) => k.pid === r.pid)?.status);
        expect(statuses.filter((st) => st === 'exited').length).toBeGreaterThan(0);
        expect(statuses.filter((st) => st !== 'exited' && st !== 'gone')).toEqual([]);
        expect(run.killed?.filter((k) => k.status.startsWith('error'))).toEqual([]);
        expect(stillRunning(children, run.processes ?? [])).toEqual([]);
      } finally {
        await finish(browser, cdp);
      }
    }, 120_000);

    it('under Constrained Language Mode the walk ends the browser and waits for its exiting children', async () => {
      const { browser, cdp, launchedAtMs, children } = await launch();
      try {
        // No upper bound: Node holds the browser's handle, so its PID stays its own.
        const out = await underClm(
          windowsTreeKillScript({
            browserPid: browser.pid ?? -1,
            notBeforeUs: (launchedAtMs - WINDOWS_CLOCK_SLACK_MS) * 1_000,
            waitMs: 2_000,
          }),
        );
        const walk = parseWindowsTreeKillOutput(out);
        expect(walk).toMatchObject({
          snapshot: 'cim',
          handles: 'get-process',
          browser: 'exited',
          remaining: [],
        });
        expect(stillRunning(children, await table('after the CLM walk'))).toEqual([]);
      } finally {
        await finish(browser, cdp);
      }
    }, 120_000);

    it('under Constrained Language Mode the P0-27e fallback waits for the children of a killed browser', async () => {
      const { browser, cdp, children } = await launch();
      try {
        // Ends the browser, as the teardown does before the fallback runs; its job object then
        // ends the sandboxed children, which Get-Process may report exited while they exit.
        process.kill(browser.pid ?? -1);
        const out = await underClm(windowsKillScript(children, 2_000, true));
        const { killed, processes, handles } = parseWindowsKillOutput(out);
        expect(handles).toBe('get-process');
        expect(killed?.map((k) => k.pid).sort()).toEqual(children.map((r) => r.pid).sort());
        expect(processes).toBeDefined();
        expect(stillRunning(children, processes ?? [])).toEqual([]);
      } finally {
        await finish(browser, cdp);
      }
    }, 120_000);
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
