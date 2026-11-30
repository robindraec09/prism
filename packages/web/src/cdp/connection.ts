import type { CdpTransport } from './transport.js';

/**
 * A CDP error response (`{ error: { code, message } }`), or the connection closing while a
 * command was pending (`code` is `-1` then).
 *
 * @example
 * ```ts
 * import { CdpError } from './connection.js'; // internal module
 *
 * const err = new CdpError('DOM.resolveNode', -32000, 'No node with given id found');
 * err.message; // 'DOM.resolveNode: No node with given id found'
 * ```
 */
export class CdpError extends Error {
  override readonly name = 'CdpError';

  /**
   * @param method - The CDP method that failed.
   * @param code - The CDP error code; `-1` when the connection closed first.
   * @param detail - The browser's message.
   */
  constructor(
    readonly method: string,
    readonly code: number,
    readonly detail: string,
  ) {
    super(`${method}: ${detail}`);
  }
}

/**
 * Per-command options for {@link CdpConnection.send}.
 *
 * @example
 * ```ts
 * import type { SendOptions } from './connection.js'; // internal module
 *
 * const opts: SendOptions = { sessionId: 'A1B2', signal: AbortSignal.timeout(5_000) };
 * ```
 */
export interface SendOptions {
  /** Flat-mode target session (`Target.attachToTarget { flatten: true }`). */
  readonly sessionId?: string;
  /** Rejects the pending command (with the signal's reason) when aborted. */
  readonly signal?: AbortSignal;
}

type EventHandler = (params: Record<string, unknown>, sessionId: string | undefined) => void;

interface Pending {
  readonly method: string;
  readonly resolve: (result: Record<string, unknown>) => void;
  readonly reject: (err: unknown) => void;
  readonly cleanup: () => void;
}

interface IncomingMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: string };
  sessionId?: string;
}

/**
 * A Chrome DevTools Protocol client over any {@link CdpTransport}: correlates command IDs with
 * responses, routes events to listeners (per flat-mode session), and rejects every pending
 * command when the transport closes.
 *
 * @example
 * ```ts
 * import { CdpConnection, type CdpTransport } from './connection.js'; // internal module
 *
 * declare const transport: CdpTransport;
 * const cdp = new CdpConnection(transport);
 * const { product } = await cdp.send<{ product: string }>('Browser.getVersion');
 * const off = cdp.on('Target.targetCreated', (params) => console.log(params));
 * off();
 * ```
 */
export class CdpConnection {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<EventHandler>>();
  private readonly closeListeners = new Set<(reason?: Error) => void>();
  private closedReason: Error | undefined;
  private isClosed = false;

  /** @param transport - An open transport; the connection takes it over. */
  constructor(private readonly transport: CdpTransport) {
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
   * @param method - CDP method, for example `Page.navigate`.
   * @param params - Method parameters.
   * @param options - Target session and abort signal.
   * @returns The command's result object.
   * @throws {@link CdpError} on a CDP error response or when the connection closes first.
   *
   * @example
   * ```ts
   * await cdp.send('Page.navigate', { url: 'https://example.com' }, { sessionId });
   * ```
   */
  send<T = Record<string, unknown>>(
    method: string,
    params: object = {},
    options: SendOptions = {},
  ): Promise<T> {
    if (this.isClosed) {
      return Promise.reject(new CdpError(method, -1, `connection closed${this.reasonSuffix()}`));
    }
    const { signal, sessionId } = options;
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
      const message: Record<string, unknown> = { id, method, params };
      if (sessionId !== undefined) message['sessionId'] = sessionId;
      this.transport.send(JSON.stringify(message));
    });
  }

  /**
   * Listens to a CDP event, from every session.
   *
   * @param method - Event name, for example `Page.lifecycleEvent`.
   * @param handler - Receives the event params and the session it came from.
   * @returns A function that removes the listener.
   *
   * @example
   * ```ts
   * const off = cdp.on('Page.lifecycleEvent', (params, sessionId) => {});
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
   * cdp.onClose(() => console.log('browser gone'));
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
   * Closes the transport; pending commands reject with {@link CdpError}.
   *
   * @example
   * ```ts
   * cdp.close();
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
      return; // Not CDP; nothing can be correlated with it.
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      pending.cleanup();
      if (message.error !== undefined) {
        const detail =
          message.error.data === undefined
            ? message.error.message
            : `${message.error.message} (${message.error.data})`;
        pending.reject(new CdpError(pending.method, message.error.code, detail));
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }
    if (typeof message.method === 'string') {
      const set = this.listeners.get(message.method);
      if (set === undefined) return;
      for (const handler of [...set]) handler(message.params ?? {}, message.sessionId);
    }
  }

  private handleClose(reason?: Error): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.closedReason = reason;
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(new CdpError(pending.method, -1, `connection closed${this.reasonSuffix()}`));
    }
    this.pending.clear();
    for (const handler of [...this.closeListeners]) handler(reason);
    this.closeListeners.clear();
  }

  private reasonSuffix(): string {
    return this.closedReason === undefined ? '' : `: ${this.closedReason.message}`;
  }
}
