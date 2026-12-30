import { describe, expect, it } from 'vitest';

import { WebSocketTransport, type WebSocketLike } from './transport.js';

type Listener = (event: never) => void;

/** A scripted WebSocket: the test fires its events. */
class FakeSocket implements WebSocketLike {
  readyState = 0;
  binaryType = 'blob';
  readonly sent: string[] = [];
  readonly closes: (number | undefined)[] = [];
  private readonly listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number): void {
    this.closes.push(code);
    this.readyState = 3;
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  fire(type: string, event: unknown = {}): void {
    if (type === 'open') this.readyState = 1;
    if (type === 'close') this.readyState = 3;
    for (const listener of this.listeners.get(type) ?? []) listener(event as never);
  }
}

async function connected(): Promise<{ socket: FakeSocket; transport: WebSocketTransport }> {
  let socket: FakeSocket | undefined;
  const pending = WebSocketTransport.connect('ws://127.0.0.1:1/session', undefined, (url) => {
    socket = new FakeSocket(url);
    return socket;
  });
  if (socket === undefined) throw new Error('no socket');
  socket.fire('open');
  return { socket, transport: await pending };
}

describe('WebSocketTransport', () => {
  it('resolves once the socket opens, and passes text frames through', async () => {
    const { socket, transport } = await connected();
    expect(socket.url).toBe('ws://127.0.0.1:1/session');
    expect(socket.binaryType).toBe('arraybuffer');
    const received: string[] = [];
    transport.onMessage = (message) => received.push(message);
    socket.fire('message', { data: '{"type":"event"}' });
    socket.fire('message', { data: new TextEncoder().encode('{"id":1}').buffer });
    socket.fire('message', { data: 42 });
    expect(received).toEqual(['{"type":"event"}', '{"id":1}']);
    transport.send('{"id":2}');
    expect(socket.sent).toEqual(['{"id":2}']);
  });

  it('rejects when the socket fails or closes before it opens, or the signal aborts', async () => {
    let socket: FakeSocket | undefined;
    const make = (url: string): FakeSocket => {
      socket = new FakeSocket(url);
      return socket;
    };
    const failed = WebSocketTransport.connect('ws://x/session', undefined, make);
    socket?.fire('error', { message: 'ECONNREFUSED' });
    await expect(failed).rejects.toThrow('Could not connect to ws://x/session: ECONNREFUSED');
    // undici can leave a failed socket CONNECTING: it is closed, not left open.
    expect(socket?.closes).toHaveLength(1);

    const closed = WebSocketTransport.connect('ws://x/session', undefined, make);
    socket?.fire('close', { code: 1006, reason: '' });
    await expect(closed).rejects.toThrow('closed the connection before it opened (code 1006)');

    const controller = new AbortController();
    const aborted = WebSocketTransport.connect('ws://x/session', controller.signal, make);
    controller.abort(new Error('timed out'));
    await expect(aborted).rejects.toThrow('timed out');
    expect(socket?.closes).toHaveLength(1);

    await expect(
      WebSocketTransport.connect('ws://x/session', controller.signal, make),
    ).rejects.toThrow('timed out');
  });

  it('reports an abnormal close with its code, a normal one without a reason, once', async () => {
    const { socket, transport } = await connected();
    const reasons: (Error | undefined)[] = [];
    transport.onClose = (reason) => reasons.push(reason);
    socket.fire('close', { code: 1006, reason: 'gone' });
    socket.fire('error', {});
    expect(reasons).toHaveLength(1);
    expect(reasons[0]?.message).toBe('WebSocket closed with code 1006 (gone)');
    // Nothing is sent or delivered after the close.
    transport.send('late');
    expect(socket.sent).toEqual([]);

    const second = await connected();
    const normal: (Error | undefined)[] = [];
    second.transport.onClose = (reason) => normal.push(reason);
    second.socket.fire('close', { code: 1000, reason: '' });
    expect(normal).toEqual([undefined]);
  });

  it('close() closes the socket with 1000 and calls onClose once', async () => {
    const { socket, transport } = await connected();
    let calls = 0;
    transport.onClose = () => {
      calls++;
    };
    transport.close();
    transport.close();
    socket.fire('close', { code: 1000, reason: '' });
    expect(socket.closes).toEqual([1000]);
    expect(calls).toBe(1);
  });
});
