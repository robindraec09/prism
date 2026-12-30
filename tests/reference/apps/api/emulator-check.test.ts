import { execFileSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import {
  deviceCommand,
  isNetworkNotReady,
  parseRawHttp,
  untilNetworkReady,
} from './emulator-check.ts';

describe('emulator check helpers', () => {
  it('parses a raw HTTP/1.1 response', () => {
    const res = parseRawHttp(
      'HTTP/1.1 302 Found\r\nLocation: /redirect/0\r\nX-A: b: c\r\n\r\nbody',
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/redirect/0');
    expect(res.headers.get('x-a')).toBe('b: c');
    expect(res.body).toBe('body');
    expect(() => parseRawHttp('')).toThrow(/No HTTP response head/);
    expect(() => parseRawHttp('SSH-2.0\r\n\r\n')).toThrow(/Not an HTTP status line/);
  });

  it('refuses paths that could break out of the device shell command', () => {
    expect(() => deviceCommand(1, "/x'; reboot; '")).toThrow(/Unsafe path/);
    expect(() => deviceCommand(1, 'x')).toThrow(/Unsafe path/);
  });

  // The device shell is mksh; any POSIX sh reads printf escapes the same way. `nc` is replaced
  // by `cat`, so the test sees the bytes the device would send.
  it.skipIf(process.platform === 'win32')(
    'builds a command whose printf writes a valid request',
    () => {
      const command = deviceCommand(4000, '/openapi.json', 0);
      const sent = execFileSync('sh', ['-c', `nc() { cat; }; ${command}`], { encoding: 'utf8' });
      expect(sent).toBe(
        'GET /openapi.json HTTP/1.1\r\nHost: 10.0.2.2:4000\r\nConnection: close\r\n\r\n',
      );
      expect(command).toContain('; sleep 0) | nc -w 10 10.0.2.2 4000');
      expect(deviceCommand(4000, '/health')).toContain('; sleep 3) | nc');
    },
  );

  it('waits for the emulator network, and only for that', async () => {
    const unreachable = Object.assign(new Error('Command failed: adb shell …'), {
      stderr: 'nc: connect: Network is unreachable\n',
    });
    const refused = Object.assign(new Error('Command failed: adb shell …'), {
      stderr: 'nc: connect: Connection refused\n',
    });
    expect(isNetworkNotReady(unreachable)).toBe(true);
    expect(isNetworkNotReady(refused)).toBe(false);

    let clock = 0;
    const waits: number[] = [];
    const clockOptions = {
      timeoutMs: 10_000,
      intervalMs: 2_000,
      now: () => clock,
      sleep: (ms: number) => {
        clock += ms;
        return Promise.resolve();
      },
      onWait: (n: number) => waits.push(n),
    };

    let calls = 0;
    const ok = await untilNetworkReady(() => {
      calls++;
      return calls < 3 ? Promise.reject(unreachable) : Promise.resolve('up');
    }, clockOptions);
    expect(ok).toBe('up');
    expect(waits).toEqual([1, 2]);

    // A refused connection is a real failure: no retry.
    calls = 0;
    await expect(
      untilNetworkReady(() => {
        calls++;
        return Promise.reject(refused);
      }, clockOptions),
    ).rejects.toBe(refused);
    expect(calls).toBe(1);

    // The network never comes up: the last error is thrown at the deadline.
    clock = 0;
    calls = 0;
    await expect(
      untilNetworkReady(() => {
        calls++;
        return Promise.reject(unreachable);
      }, clockOptions),
    ).rejects.toBe(unreachable);
    expect(calls).toBe(6);
    expect(clock).toBe(10_000);
  });
});
