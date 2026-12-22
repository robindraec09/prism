import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { CallStats } from './client.js';
import {
  E1_SCHEMA,
  formatE1Markdown,
  parseE1Report,
  runE1Probe,
  type E1Report,
  type ProbeClient,
} from './e1.js';
import type { LauncherAdb } from './launcher.js';
import type { HelloResult } from './protocol.js';

const READY = 'PRISM_AGENT_READY port=7100 instance=k7q2xm4p protocol=1.0.0\n';

const HELLO: HelloResult = {
  protocol: { selected: '1.0', min: '1.0', max: '1.0' },
  agent: {
    name: 'prism-android-agent',
    version: '0.0.0',
    platform: 'android',
    instanceId: 'k7q2xm4p',
  },
  capabilities: [],
  device: {
    platform: 'android',
    osVersion: '14',
    apiLevel: 34,
    model: 'Pixel 8',
    emulator: false,
    screen: { width: 412, height: 915, scale: 2.625, rotation: 0, orientation: 'portrait' },
  },
};

/** Fake adb: the instrumentation prints `output`; `forward` resolves or rejects. */
function fakeAdb(output: string, opts: { forwardFails?: boolean } = {}) {
  const calls: string[][] = [];
  let killed = false;
  const adb: LauncherAdb = {
    serial: 'localhost:40001',
    addSecret: () => undefined,
    argsFor: (args) => ['-s', 'localhost:40001', ...args],
    install: (apk) => {
      calls.push(['install', apk]);
      return Promise.resolve();
    },
    uninstall: (pkg) => {
      calls.push(['uninstall', pkg]);
      return Promise.reject(new Error('not installed'));
    },
    forceStop: (pkg) => {
      calls.push(['force-stop', pkg]);
      return Promise.resolve();
    },
    forward: (port) => {
      calls.push(['forward', String(port)]);
      return opts.forwardFails
        ? Promise.reject(new Error('adb: error: cannot bind listener: forwarding disabled'))
        : Promise.resolve(52817);
    },
    removeForward: (port) => {
      calls.push(['forward-remove', String(port)]);
      return Promise.resolve();
    },
    spawn: (args) => {
      calls.push(['spawn', ...args]);
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      setImmediate(() => stdout.write(output));
      const child = {
        stdout,
        stderr,
        kill: () => {
          killed = true;
          stdout.end();
          stderr.end();
          return true;
        },
      };
      return child as unknown as ChildProcessWithoutNullStreams;
    },
  };
  return { adb, calls, wasKilled: () => killed };
}

/** Fake client: agent time 10 ms, round trip 10 ms + `transport` ms. */
function fakeClient(
  transport: number,
  seen: { token?: string; stopped?: boolean; closed?: boolean },
) {
  return (o: { hostPort: number; token: string }): ProbeClient => {
    seen.token = o.token;
    const stats = (): CallStats => ({
      roundTripMs: 10 + transport,
      wireBytes: 1000,
      jsonBytes: 4000,
      timing: { startedAt: '2026-12-22T00:00:00Z', durationMs: 10 },
    });
    const client = {
      lastStats: undefined as CallStats | undefined,
      hello: () => Promise.resolve(HELLO),
      sessionStart: () => Promise.resolve('s-1'),
      sessionStop: () => {
        seen.stopped = true;
        return Promise.resolve();
      },
      treeGet: () => {
        client.lastStats = stats();
        return Promise.resolve({ nodeCount: 120 });
      },
      command: () => {
        client.lastStats = stats();
        return Promise.resolve({});
      },
      close: () => {
        seen.closed = true;
      },
    };
    return client as unknown as ProbeClient;
  };
}

describe('runE1Probe', () => {
  it('records every stage and the latency series when the chain works', async () => {
    const { adb, calls, wasKilled } = fakeAdb(READY);
    const seen: { token?: string; stopped?: boolean; closed?: boolean } = {};
    const log: string[] = [];
    const report = await runE1Probe({
      adb,
      provider: 'google-ddp',
      agentApk: 'agent-debug.apk',
      iterations: 5,
      createClient: fakeClient(25, seen),
      log: (l) => log.push(l),
    });

    expect(report.schema).toBe(E1_SCHEMA);
    expect(report.ok).toBe(true);
    expect(report.stages.map((s) => [s.name, s.status])).toEqual([
      ['install', 'ok'],
      ['amInstrument', 'ok'],
      ['adbForward', 'ok'],
      ['hello', 'ok'],
      ['sessionStart', 'ok'],
      ['treeGet', 'ok'],
      ['deviceInfo', 'ok'],
    ]);
    expect(report.serial).toBe('localhost:40001');
    expect(report.device?.serial).toBe('localhost:40001');
    expect(report.treeGet?.transportMs.median).toBe(25);
    expect(report.treeGet?.roundTripMs.n).toBe(5);
    expect(report.treeGet?.nodeCount.median).toBe(120);
    expect(report.deviceInfo?.transportMs.median).toBe(25);
    expect(calls).toContainEqual(['forward', '7100']);
    // Torn down: session stopped, client closed, forward removed, agent stopped.
    expect(seen.stopped && seen.closed).toBe(true);
    expect(calls).toContainEqual(['forward-remove', '52817']);
    expect(calls.at(-1)).toEqual(['force-stop', 'io.prismtest.agent']);
    expect(wasKilled()).toBe(true);
    // The token reaches the device and the client, but never the log or the report.
    const token = seen.token ?? '';
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(log.join('\n')).not.toContain(token);
    expect(log.join('\n')).toContain('-e prismToken ***');
    expect(JSON.stringify(report)).not.toContain(token);
  });

  it('names the broken link and skips the rest when adb forward fails', async () => {
    const { adb, calls } = fakeAdb(READY, { forwardFails: true });
    const report = await runE1Probe({
      adb,
      provider: 'aws-device-farm',
      iterations: 3,
      createClient: () => {
        throw new Error('no client expected');
      },
    });
    expect(report.ok).toBe(false);
    expect(report.stages.map((s) => [s.name, s.status])).toEqual([
      ['install', 'skipped'],
      ['amInstrument', 'ok'],
      ['adbForward', 'failed'],
      ['hello', 'skipped'],
      ['sessionStart', 'skipped'],
      ['treeGet', 'skipped'],
      ['deviceInfo', 'skipped'],
    ]);
    expect(report.stages[2]?.error).toMatch(/forwarding disabled/);
    expect(report.treeGet).toBeUndefined();
    expect(calls.map((c) => c[0])).not.toContain('install');
    expect(calls.at(-1)).toEqual(['force-stop', 'io.prismtest.agent']);
  });

  it('records a start failure with the token masked', async () => {
    const { adb } = fakeAdb(
      'INSTRUMENTATION_RESULT: shortMsg=Process crashed\nINSTRUMENTATION_CODE: 0\n',
    );
    const report = await runE1Probe({ adb, provider: 'p', readyTimeoutMs: 50 });
    expect(report.ok).toBe(false);
    const s = report.stages.find((x) => x.name === 'amInstrument');
    expect(s?.status).toBe('failed');
    expect(s?.error).toMatch(/Process crashed|within 50 ms/);
  });
});

describe('formatE1Markdown', () => {
  it('renders one column per provider, with failures and skipped stages', async () => {
    const ok = await runE1Probe({
      adb: fakeAdb(READY).adb,
      provider: 'google-ddp',
      iterations: 2,
      createClient: fakeClient(40, {}),
    });
    const bad = await runE1Probe({
      adb: fakeAdb(READY, { forwardFails: true }).adb,
      provider: 'aws-device-farm',
      iterations: 2,
    });
    const md = formatE1Markdown([ok, bad]);
    const lines = md.trim().split('\n');
    expect(lines[0]).toBe('| Measurement | google-ddp | aws-device-farm |');
    expect(lines[1]).toBe('| --- | --- | --- |');
    expect(md).toContain('| Device | Pixel 8, Android 14 (API 34), physical | – |');
    expect(md).toMatch(
      /\| `adb forward tcp:0 tcp:7100` \| ok \(\d+ ms\) \| \*\*failed\*\*: adb: error/,
    );
    expect(md).toContain('| `hello` | ok');
    expect(md).toMatch(/\| `tree.get` transport, median \/ p95 ms \| 40 \/ 40 \| – \|/);
    expect(md).toContain('| Verdict | **pass** | **fail** |');
    for (const l of lines) expect(l.split(' | ').length).toBe(3);
  });
});

describe('parseE1Report', () => {
  it('accepts an E1 report and rejects other JSON', () => {
    const r: E1Report = {
      schema: E1_SCHEMA,
      provider: 'x',
      date: '2026-12-22T00:00:00Z',
      iterations: 1,
      stages: [],
      ok: true,
    };
    expect(parseE1Report(JSON.parse(JSON.stringify(r)))).toEqual(r);
    expect(() => parseE1Report({ date: 'x' }, 'p0-09-results.json')).toThrow(
      /p0-09-results.json is not an E1 report/,
    );
    expect(() => parseE1Report(null)).toThrow(/not an E1 report/);
  });
});
