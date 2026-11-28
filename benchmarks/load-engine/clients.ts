/**
 * The HTTP clients under test. Each returns a `send()` that performs one GET and resolves with the
 * status code once the whole response body has been read.
 *
 * - http  : node:http with a keep-alive Agent (maxSockets = connection cap, LIFO reuse).
 * - fetch : global fetch (undici bundled in Node). The default dispatcher has no per-origin
 *           connection cap, so the cap is effectively the number of concurrent requests.
 * - raw   : REFERENCE ONLY. A minimal HTTP/1.1 client on node:net, used to measure the ceiling of
 *           Node's socket I/O. Prism must not ship it: load scenarios reuse the packages/api engine.
 */
import http from 'node:http';
import net from 'node:net';

export type ClientKind = 'http' | 'fetch' | 'raw';
export type Send = () => Promise<number>;

export interface Client {
  send: Send;
  close(): void;
}

export function createClient(kind: ClientKind, url: string, maxConns: number): Client {
  switch (kind) {
    case 'http':
      return httpClient(url, maxConns);
    case 'fetch':
      return fetchClient(url);
    case 'raw':
      return rawClient(url, maxConns);
  }
}

function httpClient(url: string, maxConns: number): Client {
  const u = new URL(url);
  const agent = new http.Agent({
    keepAlive: true,
    maxSockets: maxConns,
    maxFreeSockets: maxConns,
    scheduling: 'lifo',
  });
  const options: http.RequestOptions = {
    host: u.hostname,
    port: u.port,
    path: u.pathname + u.search,
    method: 'GET',
    agent,
  };
  const send: Send = () =>
    new Promise<number>((resolve, reject) => {
      const req = http.request(options, (res) => {
        res.on('error', reject);
        res.on('end', () => resolve(res.statusCode ?? 0));
        res.resume();
      });
      req.on('error', reject);
      req.end();
    });
  return { send, close: () => agent.destroy() };
}

function fetchClient(url: string): Client {
  const send: Send = async () => {
    const res = await fetch(url);
    await res.arrayBuffer();
    return res.status;
  };
  return { send, close: () => undefined };
}

interface Waiter {
  resolve: (status: number) => void;
  reject: (err: Error) => void;
}

const HEADER_END = Buffer.from('\r\n\r\n');

class RawConn {
  socket: net.Socket;
  buf: Buffer = Buffer.alloc(0);
  waiter: Waiter | null = null;
  dead = false;

  constructor(host: string, port: number, onDead: (c: RawConn) => void) {
    this.socket = net.connect({ host, port, noDelay: true });
    this.socket.on('data', (chunk: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      this.parse();
    });
    const fail = (err?: Error): void => {
      this.dead = true;
      this.waiter?.reject(err ?? new Error('socket closed'));
      this.waiter = null;
      onDead(this);
    };
    this.socket.on('error', fail);
    this.socket.on('close', () => fail());
  }

  parse(): void {
    if (!this.waiter) return;
    const end = this.buf.indexOf(HEADER_END);
    if (end < 0) return;
    const head = this.buf.toString('latin1', 0, end);
    const m = /\r\ncontent-length:\s*(\d+)/i.exec(head);
    const len = m ? Number(m[1]) : 0;
    const total = end + 4 + len;
    if (this.buf.length < total) return;
    const status = Number(head.slice(9, 12));
    this.buf = this.buf.subarray(total);
    const w = this.waiter;
    this.waiter = null;
    w.resolve(status);
  }

  request(reqBytes: Buffer, w: Waiter): void {
    this.waiter = w;
    this.socket.write(reqBytes);
  }
}

function rawClient(url: string, maxConns: number): Client {
  const u = new URL(url);
  const host = u.hostname;
  const port = Number(u.port);
  const reqBytes = Buffer.from(
    `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nConnection: keep-alive\r\n\r\n`,
  );
  const idle: RawConn[] = [];
  const queue: Waiter[] = [];
  const all = new Set<RawConn>();
  const onDead = (c: RawConn): void => {
    all.delete(c);
    const i = idle.indexOf(c);
    if (i >= 0) idle.splice(i, 1);
  };
  const dispatch = (c: RawConn, w: Waiter): void => {
    c.request(reqBytes, {
      resolve: (s) => {
        const next = queue.shift();
        if (next) dispatch(c, next);
        else idle.push(c);
        w.resolve(s);
      },
      reject: w.reject,
    });
  };
  const send: Send = () =>
    new Promise<number>((resolve, reject) => {
      const w: Waiter = { resolve, reject };
      const c = idle.pop();
      if (c) return dispatch(c, w);
      if (all.size < maxConns) {
        const nc = new RawConn(host, port, onDead);
        all.add(nc);
        return dispatch(nc, w);
      }
      queue.push(w);
    });
  return {
    send,
    close: () => {
      for (const c of all) c.socket.destroy();
    },
  };
}
