import type { BidiTransport } from '../bidi/transport.js';

/** A BiDi command as the fake browser received it. */
export interface SentBidiCommand {
  readonly id: number;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/** Answers one command: return a result, throw a {@link FakeBidiError} for an error answer. */
export type BidiHandler = (params: Record<string, unknown>) => unknown | Promise<unknown>;

/** A BiDi error the fake browser answers with. */
export class FakeBidiError extends Error {
  constructor(
    readonly error: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * An in-memory WebDriver BiDi browser for unit tests: answers commands from `handlers`
 * (asynchronously, like a real socket), records everything sent, and can push events or close
 * the channel. Commands without a handler answer `{}`.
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

  /** Simulates the browser going away (an abnormal close, with a reason). */
  crash(reason = new Error('WebSocket closed with code 1006')): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.(reason);
  }

  emit(method: string, params: Record<string, unknown>): void {
    this.onMessage?.(JSON.stringify({ type: 'event', method, params }));
  }

  /** Methods sent so far, in order. */
  methods(): string[] {
    return this.sent.map((c) => c.method);
  }

  /** The params of every command sent with `method`. */
  paramsOf(method: string): Record<string, unknown>[] {
    return this.sent.filter((c) => c.method === method).map((c) => c.params);
  }

  async answer(command: SentBidiCommand): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    if (this.closed) return;
    const handler = this.handlers[command.method];
    try {
      const result = handler === undefined ? {} : await handler(command.params);
      this.onMessage?.(JSON.stringify({ type: 'success', id: command.id, result }));
    } catch (err) {
      const answer =
        err instanceof FakeBidiError
          ? { error: err.error, message: err.message }
          : { error: 'unknown error', message: String(err) };
      this.onMessage?.(JSON.stringify({ type: 'error', id: command.id, ...answer }));
    }
  }
}
