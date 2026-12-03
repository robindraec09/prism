import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  createLineMasker,
  generateToken,
  launchAgent,
  waitForReady,
  type LauncherAdb,
} from './launcher.js';

describe('generateToken', () => {
  it('returns 32 random bytes as base64url', () => {
    const a = generateToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateToken()).not.toBe(a);
  });
});

describe('waitForReady', () => {
  it('resolves on the ready line across chunk boundaries and masks the token', async () => {
    const out = new PassThrough();
    const lines: string[] = [];
    const ready = waitForReady(out, 1000, ['SECRET'], (l) => lines.push(l));
    out.write('started with SECRET\nPRISM_AGENT_READY port=71');
    out.write('00 instance=k7q2xm4p protocol=1.0.0\r\n');
    await expect(ready).resolves.toEqual({ port: 7100, instanceId: 'k7q2xm4p', protocol: '1.0.0' });
    expect(lines[0]).toBe('started with ***');
  });

  it('rejects with masked output when the instrumentation exits first', async () => {
    const out = new PassThrough();
    const ready = waitForReady(out, 1000, ['SECRET']);
    out.end('INSTRUMENTATION_RESULT: shortMsg=Process crashed SECRET\n');
    await expect(ready).rejects.toThrow(/exited before it was ready[\s\S]*Process crashed \*\*\*/);
  });

  it('rejects at once on the start-failure line, masked', async () => {
    const out = new PassThrough();
    const ready = waitForReady(out, 60_000, ['SECRET']);
    out.write('INSTRUMENTATION_RESULT: stream=PRISM_AGENT_FAILED bad SECRET\n');
    await expect(ready).rejects.toThrow(/^Agent failed to start: bad \*\*\*\./);
  });

  it('times out', async () => {
    const out = new PassThrough();
    await expect(waitForReady(out, 20)).rejects.toThrow(/within 20 ms/);
  });
});

describe('createLineMasker', () => {
  it('masks a secret split across chunks', () => {
    const lines: string[] = [];
    const m = createLineMasker(['SECRETTOKEN'], (l) => lines.push(l));
    m.push('arg -e prismToken SECR');
    m.push(Buffer.from('ETTOKEN done\r\nnext line SECRET'));
    m.push('TOKEN');
    m.flush();
    expect(lines).toEqual(['arg -e prismToken *** done', 'next line ***']);
    expect(lines.join('\n')).not.toContain('SECR');
  });

  it('bounds the carry-over for output without newlines and still masks across the cut', () => {
    const secret = 'S'.repeat(40);
    const lines: string[] = [];
    const m = createLineMasker([secret], (l) => lines.push(l), 100);
    // 95 filler characters, then a secret split over two chunks so it crosses the 100-char cap.
    m.push('x'.repeat(95) + secret.slice(0, 20));
    m.push(secret.slice(20) + 'y'.repeat(200));
    m.flush();
    const all = lines.join('');
    expect(all).not.toContain('SSSSS');
    expect(all).toBe('x'.repeat(95) + '***' + 'y'.repeat(200));
    expect(lines.length).toBeLessThan(10);
    for (const l of lines.slice(0, -1)) expect(l.length).toBeLessThan(200);
  });

  it('keeps memory bounded for a long stream without newlines', () => {
    let emitted = 0;
    const m = createLineMasker(['TOKEN'], (l) => (emitted += l.length));
    for (let i = 0; i < 100; i++) m.push('a'.repeat(10_000));
    m.flush();
    expect(emitted).toBe(1_000_000);
  });
});

/** A fake adb that records calls; the spawned instrumentation prints `output` and exits. */
function fakeAdb(
  output: string,
  opts: { uninstallFails?: boolean } = {},
): { adb: LauncherAdb; calls: string[][] } {
  const calls: string[][] = [];
  const adb: LauncherAdb = {
    serial: 'emulator-5554',
    addSecret: () => undefined,
    argsFor: (args) => ['-s', 'emulator-5554', ...args],
    install: (apk) => {
      calls.push(['install', apk]);
      return Promise.resolve();
    },
    uninstall: (pkg) => {
      calls.push(['uninstall', pkg]);
      return opts.uninstallFails
        ? Promise.reject(new Error('adb uninstall failed: DELETE_FAILED_INTERNAL_ERROR'))
        : Promise.resolve();
    },
    forceStop: (pkg) => {
      calls.push(['force-stop', pkg]);
      return Promise.resolve();
    },
    forward: () => Promise.reject(new Error('not expected')),
    removeForward: () => Promise.resolve(),
    spawn: (args) => {
      calls.push(['spawn', ...args]);
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      setImmediate(() => {
        stdout.end(output);
        stderr.end();
      });
      const child = { stdout, stderr, kill: () => true };
      return child as unknown as ChildProcessWithoutNullStreams;
    },
  };
  return { adb, calls };
}

describe('launchAgent', () => {
  it('installs the one agent APK and starts PrismInstrumentation', async () => {
    const { adb, calls } = fakeAdb('PRISM_AGENT_FAILED test stop\n');
    const log: string[] = [];
    await expect(
      launchAgent({ adb, agentApk: 'agent-debug.apk', log: (l) => log.push(l) }),
    ).rejects.toThrow(/Agent failed to start: test stop/);

    expect(calls.map((c) => c[0])).toEqual([
      'uninstall',
      'install',
      'force-stop',
      'spawn',
      'force-stop',
    ]);
    expect(calls[0]).toEqual(['uninstall', 'io.prismtest.agent.test']);
    expect(calls[1]).toEqual(['install', 'agent-debug.apk']);
    expect(calls[2]).toEqual(['force-stop', 'io.prismtest.agent']);
    const spawn = calls[3] ?? [];
    expect(spawn.slice(1, 5)).toEqual(['shell', 'am', 'instrument', '-w']);
    expect(spawn.at(-1)).toBe('io.prismtest.agent/io.prismtest.agent.PrismInstrumentation');
    // The token is passed to the device but never logged.
    const token = spawn[spawn.indexOf('prismToken') + 1] ?? '';
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(log.join('\n')).not.toContain(token);
    expect(log.join('\n')).toContain('-e prismToken ***');
  });

  it('ignores a failed uninstall of the stale spike test APK', async () => {
    const { adb, calls } = fakeAdb('PRISM_AGENT_FAILED test stop\n', { uninstallFails: true });
    await expect(launchAgent({ adb, agentApk: 'agent-debug.apk' })).rejects.toThrow(
      /Agent failed to start: test stop/,
    );
    expect(calls.slice(0, 2)).toEqual([
      ['uninstall', 'io.prismtest.agent.test'],
      ['install', 'agent-debug.apk'],
    ]);
  });

  it('skips the install when no APK is given', async () => {
    const { adb, calls } = fakeAdb('INSTRUMENTATION_CODE: 0\n');
    await expect(launchAgent({ adb })).rejects.toThrow(/exited before it was ready/);
    expect(calls.map((c) => c[0])).toEqual(['force-stop', 'spawn', 'force-stop']);
  });
});
