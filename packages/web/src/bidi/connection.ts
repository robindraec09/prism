import type { BidiTransport } from './transport.js';

/**
 * The `error` of {@link BidiError} when the connection closed while the command was pending (or
 * before it was sent). Not a WebDriver BiDi error code.
 */
export const CONNECTION_CLOSED = 'connection closed';

/** The `code` of the process warning emitted when a BiDi event handler throws. */
export const BIDI_HANDLER_WARNING_CODE = 'PRISM_BIDI_HANDLER';

/**
 * A WebDriver BiDi error response (`{ type: 'error', error, message }`), or the connection
 * closing while a command was pending (`error` is {@link CONNECTION_CLOSED} then).
 *
 * @example
 * ```ts
 * import { BidiError } from './connection.js'; // internal module
 *
 * const err = new BidiError('browsingContext.navigate', 'invalid argument', 'Expected "url" to be a valid URL');
 * err.message; // 'browsingContext.navigate: invalid argument: Expected "url" to be a valid URL'
 * ```
 */
export class BidiError extends Error {
  override readonly name = 'BidiError';

  /**
   * @param method - The BiDi command that failed.
   * @param error - The BiDi error code, for example `no such frame`; {@link CONNECTION_CLOSED}
   *   when the connection closed first.
   * @param detail - The browser's message.
   */
  constructor(
    readonly method: string,
    readonly error: string,
    readonly detail: string,
  ) {
    super(`${method}: ${error}${detail === '' ? '' : `: ${detail}`}`);
  }

  /** `true` when the connection closed before the command was answered. */
  get disconnected(): boolean {
    return this.error === CONNECTION_CLOSED;
  }
}

/**
 * Per-command options for {@link BidiConnection.send}.
 *
 * @example
 * ```ts
 * import type { BidiSendOptions } from './connection.js'; // internal module
 *
 * const opts: BidiSendOptions = { signal: AbortSignal.timeout(5_000) };
 * ```
 */
export interface BidiSendOptions {
  /** Rejects the pending command (with the signal's reason) when aborted. */
  readonly signal?: AbortSignal;
}

type EventHandler = (params: Record<string, unknown>) => void;

interface Pending {
  readonly method: string;
  readonly resolve: (result: Record<string, unknown>) => void;
  readonly reject: (err: unknown) => void;
  readonly cleanup: () => void;
}

interface IncomingMessage {
  type?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
  message?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A WebDriver BiDi client over any {@link BidiTransport}: numbers commands, correlates each
 * `success` or `error` response with its command by `id` (in any order), routes `event`
 * messages to listeners, and rejects every pending command when the transport closes.
 * Messages it cannot parse or correlate (an error with `id: null`, an answer to a command
 * already given up) are ignored.
 *
 * @example
 * ```ts
 * import { BidiConnection } from './connection.js'; // internal module
 * import type { BidiTransport } from './transport.js'; // internal module
 *
 * declare const transport: BidiTransport;
 * const bidi = new BidiConnection(transport);
 * const { ready } = await bidi.send<{ ready: boolean }>('session.status');
 * const off = bidi.on('browsingContext.load', (params) => console.log(params['url']));
 * off();
 * ```
 */
export class BidiConnection {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<EventHandler>>();
  private readonly closeListeners = new Set<(reason?: Error) => void>();
  private closedReason: Error | undefined;
  private isClosed = false;

  /** @param transport - An open transport; the connection takes it over. */
  constructor(private readonly transport: BidiTransport) {
    transport.onMessage = (message) => this.dispatch(message);
    transport.onClose = (reason) => this.handleClose(reason);
  }

  /** `true` once the transport has closed. */
  get closed(): boolean {
    return this.isClosed;
  }

  /**
   * Sends a command and resolves with its `result`.
   *
   * @param method - BiDi command, for example `browsingContext.navigate`.
   * @param params - Command parameters.
   * @param options - Abort signal.
   * @returns The command's result object.
   * @throws {@link BidiError} on an error response or when the connection closes first.
   *
   * @example
   * ```ts
   * await bidi.send('browsingContext.navigate', { context, url: 'https://example.com', wait: 'complete' });
   * ```
   */
  send<T = Record<string, unknown>>(
    method: string,
    params: object = {},
    options: BidiSendOptions = {},
  ): Promise<T> {
    if (this.isClosed) {
      return Promise.reject(new BidiError(method, CONNECTION_CLOSED, this.reasonText()));
    }
    const { signal } = options;
    if (signal?.aborted === true) return Promise.reject(signal.reason as Error);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        this.pending.delete(id);
        reject(signal?.reason as Error);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        method,
        resolve: resolve as (result: Record<string, unknown>) => void,
        reject,
        cleanup: () => signal?.removeEventListener('abort', onAbort),
      });
      this.transport.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * Listens to a BiDi event. The browser only sends events the session subscribed to
   * (`session.subscribe`).
   *
   * @param method - Event name, for example `network.responseStarted`.
   * @param handler - Receives the event params.
   * @returns A function that removes the listener.
   *
   * @example
   * ```ts
   * const off = bidi.on('browsingContext.load', (params) => {});
   * ```
   */
  on(method: string, handler: EventHandler): () => void {
    let set = this.listeners.get(method);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  /**
   * Calls `handler` once when the transport closes (immediately if already closed).
   *
   * @example
   * ```ts
   * bidi.onClose(() => console.log('browser gone'));
   * ```
   */
  onClose(handler: (reason?: Error) => void): () => void {
    if (this.isClosed) {
      handler(this.closedReason);
      return () => undefined;
    }
    this.closeListeners.add(handler);
    return () => this.closeListeners.delete(handler);
  }

  /**
   * Closes the transport; pending commands reject with {@link BidiError}.
   *
   * @example
   * ```ts
   * bidi.close();
   * ```
   */
  close(): void {
    this.transport.close();
    this.handleClose();
  }

  private dispatch(raw: string): void {
    let message: IncomingMessage;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return;
      message = parsed;
    } catch {
      return; // Not JSON; nothing can be correlated with it.
    }
    if (message.type === 'event') {
      if (typeof message.method !== 'string') return;
      const set = this.listeners.get(message.method);
      if (set === undefined) return;
      const params = isRecord(message.params) ? message.params : {};
      for (const handler of [...set]) {
        // A handler that throws must not end the WebSocket's message listener (an uncaught
        // exception there ends the process) nor keep the other handlers from running.
        try {
          handler(params);
        } catch (err) {
          process.emitWarning(
            `A WebDriver BiDi ${message.method} event handler threw: ${(err as Error)?.message ?? String(err)}`,
            { code: BIDI_HANDLER_WARNING_CODE },
          );
        }
      }
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (pending === undefined) return;
    this.pending.delete(message.id);
    pending.cleanup();
    if (message.type === 'error') {
      pending.reject(
        new BidiError(
          pending.method,
          typeof message.error === 'string' ? message.error : 'unknown error',
          typeof message.message === 'string' ? message.message : '',
        ),
      );
      return;
    }
    pending.resolve(isRecord(message.result) ? message.result : {});
  }

  private handleClose(reason?: Error): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.closedReason = reason;
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(new BidiError(pending.method, CONNECTION_CLOSED, this.reasonText()));
    }
    this.pending.clear();
    for (const handler of [...this.closeListeners]) handler(reason);
    this.closeListeners.clear();
  }

  private reasonText(): string {
    return this.closedReason?.message ?? '';
  }
}
