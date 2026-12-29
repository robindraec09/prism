// TEMPORARY diagnostic for P0-36 (Windows timing of dropped connections). Not for merge.
import http from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { performance } from 'node:perf_hooks';

import { it } from 'vitest';

import { createHttpClient } from './client.js';

type Mode = 'destroy' | 'reset' | 'pause-destroy' | 'read-destroy' | 'garbage' | 'http-ok';

async function start(
  mode: Mode,
): Promise<{ url: string; close(): Promise<void>; accepts: number[] }> {
  const accepts: number[] = [];
  const onSocket = (socket: Socket): void => {
    accepts.push(performance.now());
    switch (mode) {
      case 'destroy':
      case 'pause-destroy':
        socket.destroy();
        return;
      case 'reset':
        socket.resetAndDestroy();
        return;
      case 'read-destroy':
        socket.once('data', () => socket.destroy());
        return;
      case 'garbage':
        socket.once('data', () => socket.end('garbage\r\n\r\n'));
        return;
      default:
    }
  };
  const server =
    mode === 'http-ok'
      ? http.createServer((_req, res) => res.end('ok'))
      : createNetServer({ pauseOnConnect: mode === 'pause-destroy' }, onSocket);
  if (mode === 'http-ok') server.on('connection', onSocket);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    accepts,
    close: () =>
      new Promise<void>((resolve) => {
        if (server instanceof http.Server) server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function stats(xs: number[]): string {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number): string =>
    (s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0).toFixed(1);
  return `min ${q(0)} p50 ${q(0.5)} p90 ${q(0.9)} max ${q(1)}`;
}

async function raw(url: string): Promise<{ connect: number; done: number; code: string }> {
  const t0 = performance.now();
  let connect = -1;
  return new Promise((resolve) => {
    const req = http.get(`${url}/x`, { agent: false }, (res) => {
      res.resume();
      res.on('end', () =>
        resolve({ connect, done: performance.now() - t0, code: String(res.statusCode) }),
      );
    });
    req.on('socket', (s: Socket) => s.once('connect', () => (connect = performance.now() - t0)));
    req.on('error', (e: NodeJS.ErrnoException) =>
      resolve({ connect, done: performance.now() - t0, code: `${e.code ?? ''}:${e.message}` }),
    );
  });
}

it('P0-36 diag: time to fail per server mode', { timeout: 60_000 }, async () => {
  const lag: number[] = [];
  for (let i = 0; i < 20; i++) {
    const t = performance.now();
    await new Promise((r) => setTimeout(r, 0));
    lag.push(performance.now() - t);
  }
  const lines = [`[P0-36] ${process.platform} node ${process.version} setTimeout(0) ${stats(lag)}`];
  for (const mode of [
    'destroy',
    'reset',
    'pause-destroy',
    'read-destroy',
    'garbage',
    'http-ok',
  ] as Mode[]) {
    const srv = await start(mode);
    const prism = createHttpClient({ baseURL: srv.url });
    const doneRaw: number[] = [];
    const conRaw: number[] = [];
    const acc: number[] = [];
    const codes = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const before = srv.accepts.length;
      const t0 = performance.now();
      const r = await raw(srv.url);
      doneRaw.push(r.done);
      conRaw.push(r.connect);
      if (srv.accepts.length > before) acc.push((srv.accepts[before] as number) - t0);
      codes.add(r.code);
    }
    const donePrism: number[] = [];
    const pcodes = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      try {
        const res = await prism.get('/x');
        pcodes.add(String(res.status));
      } catch (e) {
        pcodes.add(`${(e as { code?: string }).code ?? ''}:${(e as Error).message.slice(-60)}`);
      }
      donePrism.push(performance.now() - t0);
    }
    await prism.close();
    await srv.close();
    lines.push(
      `[P0-36] ${mode}: raw done ${stats(doneRaw)} | connect ${stats(conRaw)} | accept ${stats(acc)} | codes ${[...codes].join(' ; ')}`,
      `[P0-36] ${mode}: prism done ${stats(donePrism)} | codes ${[...pcodes].join(' ; ')}`,
    );
  }
  console.log(lines.join('\n'));
});
