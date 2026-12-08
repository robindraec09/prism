import { spawn, type ChildProcess } from 'node:child_process';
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
  launchBrowserProcess,
  linuxLiveGroupMembers,
  parsePsGroupMembers,
  posixGroupAlive,
  posixGroupAliveAsync,
  psLiveGroupMembers,
  psLiveGroupMembersAsync,
  waitUntilGone,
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
