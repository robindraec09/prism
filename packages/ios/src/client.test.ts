import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { RunnerClient } from './client.js';
import { AgentError } from './protocol.js';

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

async function fakeRunner(
  handle: (req: IncomingMessage, body: Record<string, unknown> | undefined) => unknown,
): Promise<{ port: number; seen: IncomingMessage[] }> {
  const seen: IncomingMessage[] = [];
  server = createServer((req, res) => {
    seen.push(req);
    let data = '';
    req.on('data', (c: Buffer) => (data += c.toString()));
    req.on('end', () => {
      const body = data ? (JSON.parse(data) as Record<string, unknown>) : undefined;
      const out = handle(req, body);
      if (typeof out === 'number') {
        res.writeHead(out).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out));
    });
  });
  await new Promise<void>((r) => server?.listen(0, '127.0.0.1', () => r()));
  return { port: (server?.address() as AddressInfo).port, seen };
}

const timing = { startedAt: '2026-12-22T00:00:00.000Z', durationMs: 1 };

describe('RunnerClient', () => {
  it('sends the token, no Origin, the session, and decodes results', async () => {
    const token = 't'.repeat(43);
    const { port, seen } = await fakeRunner((_req, body) => {
      if (!body) return { protocol: { min: '1.0', max: '1.0' }, agent: { instanceId: 'abcdefgh' } };
      const cmd = body['cmd'];
      const base = { v: '1.0', id: body['id'], ok: true, timing };
      if (cmd === 'hello') {
        return {
          ...base,
          result: {
            protocol: { selected: '1.0', min: '1.0', max: '1.0' },
            agent: {},
            capabilities: [],
            device: {},
          },
        };
      }
      if (cmd === 'session.start')
        return { ...base, result: { session: 'abcdefgh.sess-1', launchMs: 900 } };
      if (cmd === 'action.tap')
        return { ...base, result: { at: { x: 1, y: 2 }, durationMs: 3, echo: body } };
      return {
        v: '1.0',
        id: body['id'],
        ok: false,
        error: { code: 'unsupported', message: 'no', retryable: false },
        timing,
      };
    });
    const c = new RunnerClient({ port, token });
    expect((await c.version()).agent.instanceId).toBe('abcdefgh');
    await c.hello();
    expect(
      await c.sessionStart({ app: { id: 'io.prismtest.fixture' } }, { replace: true }),
    ).toEqual({
      session: 'abcdefgh.sess-1',
      launchMs: 900,
    });
    const tap = (await c.tap(1, 2)) as unknown as { echo: Record<string, unknown> };
    expect(tap.echo['session']).toBe('abcdefgh.sess-1');
    expect(tap.echo['params']).toEqual({ target: { point: { x: 1, y: 2 } } });
    expect(c.lastStats?.timing?.durationMs).toBe(1);
    await expect(c.command('element.find')).rejects.toBeInstanceOf(AgentError);
    for (const req of seen) {
      expect(req.headers.authorization).toBe(`Bearer ${token}`);
      expect(req.headers.origin).toBeUndefined();
    }
    c.close();
  });

  it('sends timeoutMs only when it differs from the protocol default', async () => {
    const seen: Record<string, unknown>[] = [];
    const { port } = await fakeRunner((_req, body) => {
      if (body) seen.push(body);
      return { v: '1.0', id: body?.['id'], ok: true, result: {}, timing };
    });
    const c = new RunnerClient({ port, token: 'x'.repeat(43), defaultTimeoutMs: 30_000 });
    await c.command('device.info');
    await c.command('device.info', {}, { timeoutMs: 10_000 });
    expect(seen.map((b) => b['timeoutMs'])).toEqual([30_000, undefined]);
    c.close();
  });

  it('maps HTTP errors and transport failures', async () => {
    const { port } = await fakeRunner(() => 401);
    const c = new RunnerClient({ port, token: 'x'.repeat(43) });
    await expect(c.version()).rejects.toThrow('HTTP 401');
    c.close();
    const dead = new RunnerClient({ port: 1, token: 'x'.repeat(43) });
    await expect(dead.command('hello')).rejects.toMatchObject({ code: 'agent-crashed' });
    dead.close();
  });
});
