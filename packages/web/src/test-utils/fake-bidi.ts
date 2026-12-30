import type { BidiTransport } from '../bidi/transport.js';

/** A BiDi command as the fake browser received it. */
export interface SentBidiCommand {
  readonly id: number;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/** Answers one command: return a result, throw a {@link FakeBidiError} for an error response. */
export type BidiHandler = (params: Record<string, unknown>) => unknown | Promise<unknown>;

/** A WebDriver BiDi error the fake browser answers with. */
export class FakeBidiError extends Error {
  constructor(
    readonly error: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * An in-memory BiDi endpoint for unit tests: answers commands from `handlers` on a later turn
 * of the event loop (like a socket), records everything sent, and can push events, raw
 * messages, or close the channel. Commands without a handler answer `{}`.
 */
export class FakeBidiTransport implements BidiTransport {
  onMessage?: (message: string) => void;
  onClose?: (reason?: Error) => void;
  readonly sent: SentBidiCommand[] = [];
  /** Commands whose answer is held back (to test ordering, timeouts and cancellation). */
  readonly held = new Set<string>();
  closed = false;

  constructor(readonly handlers: Record<string, BidiHandler> = {}) {}

  send(message: string): void {
    if (this.closed) return;
    const command = JSON.parse(message) as SentBidiCommand;
    this.sent.push(command);
    if (this.held.has(command.method)) return;
    void this.answer(command);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.();
  }

  /** Simulates the browser going away, with a reason. */
  crash(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.(reason);
  }

  /** Pushes an event. */
  emit(method: string, params: Record<string, unknown>): void {
    this.raw({ type: 'event', method, params });
  }

  /** Pushes any message (an object is serialised). */
  raw(message: unknown): void {
    this.onMessage?.(typeof message === 'string' ? message : JSON.stringify(message));
  }

  /** The methods sent, in order. */
  methods(): string[] {
    return this.sent.map((c) => c.method);
  }

  private async answer(command: SentBidiCommand): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    const handler = this.handlers[command.method];
    try {
      const result = handler === undefined ? {} : await handler(command.params);
      if (this.closed) return;
      this.raw({ type: 'success', id: command.id, result });
    } catch (err) {
      if (this.closed) return;
      const error = err instanceof FakeBidiError ? err.error : 'unknown error';
      this.raw({
        type: 'error',
        id: command.id,
        error,
        message: (err as Error).message,
        stacktrace: '',
      });
    }
  }
}
