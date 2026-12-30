/**
 * A message channel to a browser speaking WebDriver BiDi: one JSON message per `send`, one per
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
  /** Sends one serialised BiDi message. */
  send(message: string): void;
  /** Closes the channel. Calls `onClose` once. */
  close(): void;
  /** Set by the connection: receives one serialised BiDi message. */
  onMessage?: (message: string) => void;
  /** Set by the connection: the channel closed (browser exited or `close()` was called). */
  onClose?: (reason?: Error) => void;
}

/**
 * The parts of a WebSocket the transport uses: the WHATWG `WebSocket` that Node (22 and later)
 * has as a global. Tests pass a fake through {@link WebSocketTransport.connect}'s `create`.
 */
export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(
    type: 'close',
    listener: (event: { readonly code: number; readonly reason: string }) => void,
  ): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
}

/** The message of a WebSocket error event, as ` (message)`, or `''`. */
function errorText(event: unknown): string {
  const message =
    typeof event === 'object' && event !== null && 'message' in event
      ? (event as { message: unknown }).message
      : undefined;
  return typeof message === 'string' && message !== '' ? ` (${message})` : '';
}

/** `WebSocket.OPEN`. */
const OPEN = 1;

/**
 * WebDriver BiDi over a WebSocket, on Node's built-in `WebSocket` (no WebSocket library). Text
 * frames carry one JSON message each; binary frames (which BiDi does not use) are decoded as
 * UTF-8 so a browser that sends one is still understood.
 *
 * @example
 * ```ts
 * import { WebSocketTransport } from './transport.js'; // internal module
 *
 * const transport = await WebSocketTransport.connect('ws://127.0.0.1:9222/session');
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

  private constructor(private readonly socket: WebSocketLike) {
    socket.addEventListener('message', (event) => {
      const message = this.decode(event.data);
      if (message !== undefined) this.onMessage?.(message);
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
    // The spec follows an error with a close event, but Node's WebSocket (undici) does not
    // always send that close, so an error ends the transport too (once: `finish` is idempotent).
    socket.addEventListener('error', (event) => {
      this.finish(new Error(`WebSocket error${errorText(event)}`));
    });
  }

  /**
   * Opens a WebSocket and resolves once it is open.
   *
   * @param url - The `ws://` URL, for example Firefox's `ws://127.0.0.1:<port>/session`.
   * @param signal - Aborts the connection attempt (the socket is closed).
   * @param create - Makes the socket. Default: Node's global `WebSocket`.
   * @returns The open transport.
   * @throws Error when the socket closes or fails before it opens, or with the signal's reason.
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
      let socket: WebSocketLike;
      try {
        socket = create(url);
      } catch (err) {
        reject(err as Error);
        return;
      }
      socket.binaryType = 'arraybuffer';
      let settled = false;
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
      signal?.addEventListener('abort', onAbort, { once: true });
      socket.addEventListener('open', () => settle(() => resolve(new WebSocketTransport(socket))));
      socket.addEventListener('close', (event) =>
        settle(() =>
          reject(
            new Error(
              `the WebSocket to ${url} closed before it opened (code ${String(event.code)}${event.reason === '' ? '' : `, ${event.reason}`})`,
            ),
          ),
        ),
      );
      // Node's WebSocket (undici) reports a refused or failed handshake with an error event
      // only: no close follows, and the socket stays CONNECTING.
      socket.addEventListener('error', (event) =>
        settle(() => {
          socket.close();
          reject(new Error(`could not open the WebSocket to ${url}${errorText(event)}`));
        }),
      );
    });
  }

  send(message: string): void {
    if (this.closed || this.socket.readyState !== OPEN) return;
    this.socket.send(message);
  }

  close(): void {
    if (this.closed) return;
    this.socket.close(1000);
    this.finish();
  }

  private decode(data: unknown): string | undefined {
    if (typeof data === 'string') return data;
    if (data instanceof ArrayBuffer) return this.decoder.decode(data);
    if (ArrayBuffer.isView(data)) {
      return this.decoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
    return undefined;
  }

  private finish(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.(reason);
  }
}
