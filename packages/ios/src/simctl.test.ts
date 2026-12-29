import { describe, expect, it } from 'vitest';
import {
  iosRuntimeVersion,
  parseSimDevices,
  pickSimulator,
  Simctl,
  type CommandRunner,
} from './simctl.js';

const LIST = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-15-5': [
      { udid: 'OLD', name: 'iPhone 13', state: 'Booted', isAvailable: true },
    ],
    'com.apple.CoreSimulator.SimRuntime.iOS-17-5': [
      { udid: 'PRO', name: 'iPhone 15 Pro Max', state: 'Shutdown', isAvailable: true },
      { udid: 'P15', name: 'iPhone 15', state: 'Shutdown', isAvailable: true },
      { udid: 'IPAD', name: 'iPad Air', state: 'Shutdown', isAvailable: true },
      { udid: 'GONE', name: 'iPhone 14', state: 'Shutdown', isAvailable: false },
    ],
    'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [
      { udid: 'P16', name: 'iPhone 16', state: 'Shutdown', isAvailable: true },
    ],
    'com.apple.CoreSimulator.SimRuntime.watchOS-10-0': [
      { udid: 'W', name: 'Apple Watch', state: 'Shutdown', isAvailable: true },
    ],
  },
});

describe('simulator selection', () => {
  it('parses runtimes', () => {
    expect(iosRuntimeVersion('com.apple.CoreSimulator.SimRuntime.iOS-17-5')).toEqual([17, 5]);
    expect(iosRuntimeVersion('com.apple.CoreSimulator.SimRuntime.iOS-26-0-1')).toEqual([26, 0]);
    expect(iosRuntimeVersion('com.apple.CoreSimulator.SimRuntime.tvOS-17-5')).toBeUndefined();
  });

  it('parses devices', () => {
    const d = parseSimDevices(LIST);
    expect(d).toHaveLength(7);
    expect(d.find((x) => x.udid === 'GONE')?.isAvailable).toBe(false);
    expect(d.find((x) => x.udid === 'W')?.iosVersion).toBeUndefined();
  });

  it('picks an iPhone on iOS 16+, booted first, then newest runtime and plain names', () => {
    const d = parseSimDevices(LIST);
    expect(pickSimulator(d)?.udid).toBe('P16');
    expect(pickSimulator(d, { minMajor: 15 })?.udid).toBe('OLD'); // booted wins
    expect(pickSimulator(d, { name: 'iPhone 15 Pro Max' })?.udid).toBe('PRO');
    expect(pickSimulator(d, { name: 'iPhone 14' })).toBeUndefined();
    expect(pickSimulator(d.filter((x) => x.runtime.endsWith('17-5')))?.udid).toBe('P15');
    expect(
      pickSimulator(
        d.filter((x) => x.state !== 'Booted'),
        { runtime: 'oldest' },
      )?.udid,
    ).toBe('P15');
  });
});

describe('Simctl', () => {
  it('runs xcrun simctl and tolerates an already booted device', async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = (file, args) => {
      calls.push([file, ...args]);
      if (args[1] === 'boot') {
        return Promise.reject(new Error('Unable to boot device in current state: Booted'));
      }
      if (args[1] === 'get_app_container')
        return Promise.resolve({ stdout: '/data/x\n', stderr: '' });
      return Promise.resolve({ stdout: LIST, stderr: '' });
    };
    const s = new Simctl(runner);
    expect(await s.list()).toHaveLength(7);
    await s.boot('P16');
    expect(calls.at(-1)).toEqual(['xcrun', 'simctl', 'bootstatus', 'P16', '-b']);
    expect(await s.appDataContainer('P16', 'io.prismtest.fixture')).toBe('/data/x');
  });

  it('rethrows other boot failures', async () => {
    const s = new Simctl(() => Promise.reject(new Error('Invalid device: X')));
    await expect(s.boot('X')).rejects.toThrow('Invalid device');
    await expect(s.terminate('X', 'a.b')).resolves.toBeUndefined();
  });
});
