import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { WebSocketTransport, type WebSocketLike } from './transport.js';

type Listener = (event: never) => void;

/** A scripted socket: the test opens, delivers messages and closes it. */
class FakeSocket implements WebSocketLike {
  binaryType = 'blob';
  readyState = 0;
  readonly sent: string[] = [];
  closedWith: number | undefined;
  private readonly listeners = new Map<string, Listener[]>();

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number): void {
    this.closedWith = code ?? 1005;
    this.readyState = 3;
  }
  fire(type: string, event: unknown = {}): void {
    if (type === 'open') this.readyState = 1;
    if (type === 'close') this.readyState = 3;
    for (const listener of this.listeners.get(type) ?? [])
      (listener as (e: unknown) => void)(event);
  }
}

async function open(socket = new FakeSocket()) {
  const connecting = WebSocketTransport.connect(
    'ws://127.0.0.1:1/session',
    undefined,
    () => socket,
  );
  socket.fire('open');
  const transport = await connecting;
  const received: string[] = [];
  const closes: (Error | undefined)[] = [];
  transport.onMessage = (m) => received.push(m);
  transport.onClose = (reason) => closes.push(reason);
  return { socket, transport, received, closes };
}

describe('WebSocketTransport (scripted socket)', () => {
  it('asks for binary frames as ArrayBuffer, and sends each message as one frame', async () => {
    const { socket, transport } = await open();
    expect(socket.binaryType).toBe('arraybuffer');
    transport.send('{"id":1}');
    transport.send('{"id":2}');
    expect(socket.sent).toEqual(['{"id":1}', '{"id":2}']);
  });

  it('passes text frames through and decodes binary ones as UTF-8', async () => {
    const { socket, received } = await open();
    socket.fire('message', { data: '{"type":"event"}' });
    socket.fire('message', { data: new TextEncoder().encode('{"ü":1}').buffer });
    socket.fire('message', { data: new TextEncoder().encode('{"v":2}') });
    socket.fire('message', { data: 42 });
    expect(received).toEqual(['{"type":"event"}', '{"ü":1}', '{"v":2}']);
  });

  it('reports a normal close without a reason and an abnormal one with its code', async () => {
    const a = await open();
    a.socket.fire('close', { code: 1000, reason: '' });
    expect(a.closes).toEqual([undefined]);
    const b = await open();
    b.socket.fire('close', { code: 1006, reason: '' });
    b.socket.fire('close', { code: 1006, reason: '' });
    expect(b.closes.map((r) => r?.message)).toEqual(['WebSocket closed with code 1006']);
    // An error followed by its close reports the close code (Node 24 sends both).
    const c = await open();
    c.socket.fire('error', { message: 'read ECONNRESET' });
    c.socket.fire('close', { code: 1006, reason: '' });
    expect(c.closes.map((r) => r?.message)).toEqual(['WebSocket closed with code 1006']);
    // Node's WebSocket may send an error without the close that should follow it.
    const d = await open();
    d.socket.fire('error', { message: 'read ECONNRESET' });
    d.socket.fire('error', { message: 'again' });
    expect(d.closes).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(d.closes.map((r) => r?.message)).toEqual(['WebSocket error (read ECONNRESET)']);
  });

  it('close() closes the socket with 1000 once, reports once, and drops later sends', async () => {
    const { socket, transport, closes } = await open();
    transport.close();
    transport.close();
    socket.fire('close', { code: 1000, reason: '' });
    transport.send('{"id":3}');
    expect(socket.closedWith).toBe(1000);
    expect(closes).toEqual([undefined]);
    expect(socket.sent).toEqual([]);
  });

  it('rejects when the socket closes before it opens', async () => {
    const socket = new FakeSocket();
    const connecting = WebSocketTransport.connect(
      'ws://127.0.0.1:1/session',
      undefined,
      () => socket,
    );
    socket.fire('close', { code: 1006, reason: '' });
    await expect(connecting).rejects.toThrow(
      'the WebSocket to ws://127.0.0.1:1/session closed before it opened (code 1006)',
    );
  });

  it('rejects on an error before the socket opens, with no close event (Node WebSocket)', async () => {
    const socket = new FakeSocket();
    const connecting = WebSocketTransport.connect(
      'ws://127.0.0.1:1/session',
      undefined,
      () => socket,
    );
    socket.fire('error', { message: 'Received network error or non-101 status code.' });
    await expect(connecting).rejects.toThrow(
      'could not open the WebSocket to ws://127.0.0.1:1/session (Received network error or non-101 status code.)',
    );
    expect(socket.closedWith).toBe(1005);
  });

  it('rejects with the abort reason and closes the socket when the signal fires', async () => {
    const socket = new FakeSocket();
    const controller = new AbortController();
    const connecting = WebSocketTransport.connect(
      'ws://x/session',
      controller.signal,
      () => socket,
    );
    controller.abort(new Error('timed out'));
    await expect(connecting).rejects.toThrow('timed out');
    expect(socket.closedWith).toBe(1005);
    await expect(
      WebSocketTransport.connect('ws://x/session', controller.signal, () => socket),
    ).rejects.toThrow('timed out');
  });

  it('rejects when the socket cannot be created (a malformed URL)', async () => {
    await expect(WebSocketTransport.connect('not a url')).rejects.toThrow();
  });
});

/**
 * A minimal WebSocket server (RFC 6455) for one real round trip through Node's built-in
 * `WebSocket`: it upgrades, echoes text frames with `"echo:"` in front, and closes on request.
 */
function echoServer(): Promise<{ server: Server; url: string; sockets: Socket[] }> {
  const sockets: Socket[] = [];
  const server = createServer();
  server.on('upgrade', (req, socket: Socket) => {
    sockets.push(socket);
    const accept = createHash('sha1')
      .update(`${String(req.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 2) return;
        const opcode = (buffer[0] ?? 0) & 0x0f;
        let length = (buffer[1] ?? 0) & 0x7f;
        let offset = 2;
        if (length === 126) {
          length = buffer.readUInt16BE(2);
          offset = 4;
        }
        if (buffer.length < offset + 4 + length) return;
        const mask = buffer.subarray(offset, offset + 4);
        const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
        for (let i = 0; i < payload.length; i++)
          payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
        buffer = buffer.subarray(offset + 4 + length);
        if (opcode === 8) {
          socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
          return;
        }
        const text = payload.toString('utf8');
        if (text === 'drop') {
          socket.destroy();
          return;
        }
        const reply = Buffer.from(`echo:${text}`, 'utf8');
        const header =
          reply.length < 126
            ? Buffer.from([0x81, reply.length])
            : Buffer.from([0x81, 126, reply.length >> 8, reply.length & 0xff]);
        socket.write(Buffer.concat([header, reply]));
      }
    });
    socket.on('error', () => undefined);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `ws://127.0.0.1:${String(port)}/session`, sockets });
    });
  });
}

describe('WebSocketTransport (Node WebSocket)', () => {
  let echo: { server: Server; sockets: Socket[] } | undefined;
  afterEach(async () => {
    const current = echo;
    echo = undefined;
    if (current === undefined) return;
    for (const socket of current.sockets) socket.destroy();
    await new Promise<void>((resolve) => current.server.close(() => resolve()));
  });

  it('round-trips messages and reports the peer dropping the connection', async () => {
    const started = await echoServer();
    echo = started;
    const transport = await WebSocketTransport.connect(started.url, AbortSignal.timeout(5_000));
    const received: string[] = [];
    const closed = new Promise<Error | undefined>((resolve) => {
      transport.onClose = resolve;
    });
    const got = new Promise<void>((resolve) => {
      transport.onMessage = (m) => {
        received.push(m);
        if (received.length === 2) resolve();
      };
    });
    transport.send('{"id":1}');
    transport.send(JSON.stringify({ text: 'x'.repeat(300) }));
    await got;
    expect(received[0]).toBe('echo:{"id":1}');
    expect(received[1]).toBe(`echo:${JSON.stringify({ text: 'x'.repeat(300) })}`);
    transport.send('drop');
    expect((await closed)?.message).toMatch(/code 1006/);
  });

  it('fails to connect where nothing listens', async () => {
    const stopped = await echoServer();
    const url = stopped.url;
    await new Promise<void>((resolve) => stopped.server.close(() => resolve()));
    await expect(WebSocketTransport.connect(url, AbortSignal.timeout(5_000))).rejects.toThrow(
      /could not open the WebSocket|closed before it opened/,
    );
  });
});
