import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { freePort, generateToken, launchRunner } from './launcher.js';

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

/** A fake xcodebuild: an emitter with stdout/stderr that exits on kill. */
function fakeChild(): ChildProcess & { stdout: PassThrough } {
  const child = new EventEmitter() as ChildProcess & { stdout: PassThrough };
  Object.assign(child, {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => {
      setImmediate(() => child.emit('exit', 0));
      return true;
    },
  });
  return child;
}

describe('launcher', () => {
  it('generates base64url tokens and free ports', async () => {
    expect(generateToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await freePort()).toBeGreaterThan(0);
  });

  it('starts xcodebuild with the token in the environment only, waits, and says hello', async () => {
    server = createServer((req, res) => {
      let data = '';
      req.on('data', (c: Buffer) => (data += c.toString()));
      req.on('end', () => {
        if (req.url === '/version') {
          res.end(
            JSON.stringify({
              protocol: { min: '1.0', max: '1.0' },
              agent: { instanceId: 'abcdefgh' },
            }),
          );
          return;
        }
        const body = JSON.parse(data) as { id: string; cmd: string };
        const result =
          body.cmd === 'hello'
            ? {
                protocol: { selected: '1.0', min: '1.0', max: '1.0' },
                agent: {
                  name: 'prism-ios-runner',
                  version: '0',
                  platform: 'ios',
                  instanceId: 'abcdefgh',
                },
                capabilities: ['idle.noImplicit'],
                device: { platform: 'ios' },
              }
            : {};
        res.end(
          JSON.stringify({
            v: '1.0',
            id: body.id,
            ok: true,
            result,
            timing: { startedAt: '', durationMs: 0 },
          }),
        );
      });
    });
    await new Promise<void>((r) => server?.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;

    let seenArgs: string[] = [];
    let seenEnv: NodeJS.ProcessEnv = {};
    const lines: string[] = [];
    const terminated: string[] = [];
    const child = fakeChild();
    const runner = await launchRunner({
      projectDir: '/r',
      udid: 'U1',
      port,
      spawnProcess: (args, env) => {
        seenArgs = args;
        seenEnv = env;
        const token = env['TEST_RUNNER_PRISM_TOKEN'] ?? '';
        child.stdout.write(`Test Suite started with ${token}\n`);
        child.stdout.write('PRISM_AGENT_READY port=1 instance=abcdefgh protocol=1.0.0\n');
        return child;
      },
      onLine: (l) => lines.push(l),
      simctl: { terminate: (udid, id) => Promise.resolve(void terminated.push(`${udid} ${id}`)) },
    });
    const token = seenEnv['TEST_RUNNER_PRISM_TOKEN'] ?? '';
    expect(token).toHaveLength(43);
    expect(seenArgs.join(' ')).not.toContain(token);
    expect(seenEnv['TEST_RUNNER_PRISM_PORT']).toBe(String(port));
    expect(lines[0]).toBe('Test Suite started with ***');
    expect(runner.hello.device.udid).toBe('U1');
    expect(runner.hello.capabilities).toEqual(['idle.noImplicit']);
    expect(runner.ready?.instanceId).toBe('abcdefgh');
    await runner.stop();
    expect(terminated).toEqual(['U1 io.prismtest.runner.xctrunner']);
  });

  it('fails fast on the failure line, with masked output', async () => {
    const port = await freePort();
    const child = fakeChild();
    await expect(
      launchRunner({
        projectDir: '/r',
        udid: 'U1',
        port,
        readyTimeoutMs: 20_000,
        spawnProcess: (_args, env) => {
          child.stdout.write(
            `PRISM_AGENT_FAILED bind failed ${env['TEST_RUNNER_PRISM_TOKEN'] ?? ''}\n`,
          );
          return child;
        },
        simctl: { terminate: () => Promise.resolve() },
      }),
    ).rejects.toThrow(/Runner failed to start: bind failed \*\*\*/);
  });

  it('fails when xcodebuild exits first', async () => {
    const port = await freePort();
    const child = fakeChild();
    await expect(
      launchRunner({
        projectDir: '/r',
        udid: 'U1',
        port,
        spawnProcess: () => {
          setImmediate(() => child.emit('exit', 65));
          return child;
        },
        simctl: { terminate: () => Promise.resolve() },
      }),
    ).rejects.toThrow(/xcodebuild exited \(code 65\)/);
  });
});
