/**
 * A message channel to a WebDriver BiDi endpoint: one JSON message per `send`, one per
 * `onMessage` call. {@link WebSocketTransport} implements it over Node's built-in `WebSocket`;
 * unit tests use a fake.
 *
 * @example
 * ```ts
 * import type { BidiTransport } from './transport.js'; // internal module
 *
 * const echo: BidiTransport = {
 *   send(message) { this.onMessage?.(message); },
 *   close() { this.onClose?.(); },
 * };
 * ```
 */
export interface BidiTransport {
  /** Sends one serialised message. Dropped once the channel is closed. */
  send(message: string): void;
  /** Closes the channel. Calls `onClose` once. */
  close(): void;
  /** Set by the connection: receives one serialised message. */
  onMessage?: (message: string) => void;
  /** Set by the connection: the channel closed (browser exited or `close()` was called). */
  onClose?: (reason?: Error) => void;
}

/** The parts of a `WebSocket` the transport uses; tests pass a fake. */
export interface WebSocketLike {
  readonly readyState: number;
  binaryType: string;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'error', listener: (event: { message?: string }) => void): void;
  addEventListener(
    type: 'close',
    listener: (event: { code: number; reason: string; wasClean?: boolean }) => void,
  ): void;
}

/** `WebSocket.OPEN`. */
const OPEN = 1;

/**
 * WebDriver BiDi over a WebSocket, with Node's built-in `WebSocket` client (Node 22 and later;
 * no dependency). Text frames carry one JSON message each; a binary frame is decoded as UTF-8.
 *
 * @example
 * ```ts
 * import { WebSocketTransport } from './transport.js'; // internal module
 *
 * const transport = await WebSocketTransport.connect('ws://127.0.0.1:9222/session', AbortSignal.timeout(5_000));
 * transport.onMessage = (message) => console.log(message);
 * transport.send(JSON.stringify({ id: 1, method: 'session.status', params: {} }));
 * transport.close();
 * ```
 */
export class WebSocketTransport implements BidiTransport {
  onMessage?: (message: string) => void;
  onClose?: (reason?: Error) => void;
  private closed = false;
  private readonly decoder = new TextDecoder();

  /** @param socket - An open socket; the transport takes it over. */
  constructor(private readonly socket: WebSocketLike) {
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('message', (event) => {
      if (this.closed) return;
      const { data } = event;
      const text =
        typeof data === 'string'
          ? data
          : data instanceof ArrayBuffer
            ? this.decoder.decode(data)
            : data instanceof Uint8Array
              ? this.decoder.decode(data)
              : undefined;
      if (text !== undefined) this.onMessage?.(text);
    });
    socket.addEventListener('close', (event) => {
      this.finish(
        event.code === 1000 || event.code === 1005
          ? undefined
          : new Error(
              `WebSocket closed with code ${String(event.code)}${event.reason === '' ? '' : ` (${event.reason})`}`,
            ),
      );
    });
    socket.addEventListener('error', (event) => {
      this.finish(new Error(`WebSocket error${event.message ? `: ${event.message}` : ''}`));
    });
  }

  /**
   * Opens a WebSocket and resolves once it is open.
   *
   * @param url - The `ws://` URL, for example Firefox's `ws://127.0.0.1:<port>/session`.
   * @param signal - Aborts the attempt (the socket is closed and the promise rejects with the
   *   signal's reason).
   * @param create - Makes the socket. Default: Node's built-in `WebSocket`.
   * @returns The open transport.
   * @throws Error when the connection fails or closes before it opens.
   *
   * @example
   * ```ts
   * const transport = await WebSocketTransport.connect(url, AbortSignal.timeout(5_000));
   * ```
   */
  static connect(
    url: string,
    signal?: AbortSignal,
    create: (url: string) => WebSocketLike = (u) => new WebSocket(u) as unknown as WebSocketLike,
  ): Promise<WebSocketTransport> {
    if (signal?.aborted === true) return Promise.reject(signal.reason as Error);
    return new Promise<WebSocketTransport>((resolve, reject) => {
      let settled = false;
      let socket: WebSocketLike;
      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = (): void =>
        settle(() => {
          socket.close();
          reject(signal?.reason as Error);
        });
      try {
        socket = create(url);
      } catch (err) {
        reject(err as Error);
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      socket.addEventListener('open', () => settle(() => resolve(new WebSocketTransport(socket))));
      // Node's WebSocket (undici) reports a refused or failed handshake with an error event
      // only: no close follows and the socket can stay CONNECTING, so it is closed here.
      socket.addEventListener('error', (event) =>
        settle(() => {
          try {
            socket.close();
          } catch {
            // Already closed.
          }
          reject(
            new Error(`Could not connect to ${url}${event.message ? `: ${event.message}` : ''}`),
          );
        }),
      );
      socket.addEventListener('close', (event) =>
        settle(() =>
          reject(
            new Error(`${url} closed the connection before it opened (code ${String(event.code)})`),
          ),
        ),
      );
    });
  }

  send(message: string): void {
    if (this.closed || this.socket.readyState !== OPEN) return;
    this.socket.send(message);
  }

  close(): void {
    if (this.closed) return;
    try {
      this.socket.close(1000);
    } catch {
      // Already closing; nothing to do.
    }
    this.finish();
  }

  private finish(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.(reason);
  }
}
