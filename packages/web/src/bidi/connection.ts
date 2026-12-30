import type { BidiTransport } from './transport.js';

/**
 * A WebDriver BiDi error response (`{ type: 'error', error, message }`), or the connection
 * closing while a command was pending (`closed` is `true` then, and `error` is
 * `'connection closed'`, which is not a BiDi error code).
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
   * @param error - The BiDi error code (`invalid argument`, `no such frame`, `unknown error`, …).
   * @param detail - The browser's message.
   * @param closed - `true` when the connection closed before the answer.
   */
  constructor(
    readonly method: string,
    readonly error: string,
    readonly detail: string,
    readonly closed = false,
  ) {
    super(`${method}: ${error}${detail === '' ? '' : `: ${detail}`}`);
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
  type?: string;
  id?: number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: string;
  message?: string;
}

/**
 * A WebDriver BiDi client over any {@link BidiTransport}: numbers commands, correlates
 * `success` and `error` answers with them by `id`, routes `event` messages to listeners, and
 * rejects every pending command when the transport closes. Error answers whose `id` is `null`
 * (the browser could not read a message) match no command and are dropped; a command whose
 * message was unreadable is bounded by its caller's signal.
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
   * @throws {@link BidiError} on an error answer or when the connection closes first.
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
      return Promise.reject(new BidiError(method, 'connection closed', this.reasonText(), true));
    }
    const { signal } = options;
    if (signal?.aborted === true) return Promise.reject(signal.reason);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        this.pending.delete(id);
        reject(signal?.reason);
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
   * Listens to a BiDi event. The browser sends only events a `session.subscribe` asked for.
   *
   * @param method - Event name, for example `browsingContext.contextDestroyed`.
   * @param handler - Receives the event params.
   * @returns A function that removes the listener.
   *
   * @example
   * ```ts
   * const off = bidi.on('browsingContext.contextDestroyed', (params) => {});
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
   * Closes the transport; pending commands reject with a closed {@link BidiError}.
   *
   * @example
   * ```ts
   * bidi.close();
   * ```
   */
  close(): void {
    this.transport.close();
    // A transport that does not report its own close still ends the connection.
    this.handleClose();
  }

  private dispatch(raw: string): void {
    let message: IncomingMessage;
    try {
      message = JSON.parse(raw) as IncomingMessage;
    } catch {
      return; // Not BiDi; nothing can be correlated with it.
    }
    if (typeof message !== 'object' || message === null) return;
    if (message.type === 'event') {
      if (typeof message.method !== 'string') return;
      const set = this.listeners.get(message.method);
      if (set === undefined) return;
      for (const handler of [...set]) handler(message.params ?? {});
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
          String(message.error ?? 'unknown error'),
          message.message ?? '',
        ),
      );
    } else {
      pending.resolve(message.result ?? {});
    }
  }

  private handleClose(reason?: Error): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.closedReason = reason;
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(new BidiError(pending.method, 'connection closed', this.reasonText(), true));
    }
    this.pending.clear();
    for (const handler of [...this.closeListeners]) handler(reason);
    this.closeListeners.clear();
  }

  private reasonText(): string {
    return this.closedReason?.message ?? '';
  }
}
