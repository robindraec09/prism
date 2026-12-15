import type { CdpTransport } from '../cdp/transport.js';

/** A CDP command as the fake browser received it. */
export interface SentCommand {
  readonly id: number;
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly sessionId?: string;
}

/** Answers one command: return a result, throw `{ code, message }` for a CDP error. */
export type Handler = (
  params: Record<string, unknown>,
  sessionId: string | undefined,
) => unknown | Promise<unknown>;

/** A CDP error the fake browser answers with. */
export class FakeCdpError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * An in-memory browser for unit tests: answers commands from `handlers` (asynchronously, like a
 * real pipe), records everything sent, and can push events or close the channel.
 */
export class FakeTransport implements CdpTransport {
  onMessage?: (message: string) => void;
  onClose?: (reason?: Error) => void;
  readonly sent: SentCommand[] = [];
  /** Commands whose answer is held back (to test ordering, timeouts and cancellation). */
  readonly held = new Set<string>();
  closed = false;
  /** Commands the fake browser has answered, in order. */
  readonly answered: SentCommand[] = [];
  private readonly waiters = new Set<() => void>();

  constructor(readonly handlers: Record<string, Handler> = {}) {}

  send(message: string): void {
    const command = JSON.parse(message) as SentCommand;
    this.sent.push(command);
    if (this.held.has(command.method)) return;
    void this.answer(command);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.();
  }

  /** Simulates the browser going away. */
  crash(): void {
    this.close();
  }

  emit(method: string, params: Record<string, unknown>, sessionId?: string): void {
    this.onMessage?.(
      JSON.stringify({ method, params, ...(sessionId === undefined ? {} : { sessionId }) }),
    );
  }

  /**
   * Resolves once the fake browser has answered `count` commands that match (answers given
   * earlier count too). For a command the driver sends in the background: a test awaits this
   * rather than a timer, since the fake answers on a later turn of the event loop.
   *
   * Rejects after `timeoutMs` (default 1 s) with how many matching commands were sent and
   * answered, so a command the driver never sends fails with that, not with the test's own
   * timeout. Commands are not answered after `close()`/`crash()`, nor while a held method
   * waits, so waiting on those also ends in this rejection.
   *
   * @example
   * ```ts
   * await transport.untilAnswered((c) => c.method === 'Runtime.evaluate', 2);
   * ```
   */
  untilAnswered(
    match: (command: SentCommand) => boolean,
    count = 1,
    timeoutMs = 1_000,
  ): Promise<void> {
    const done = (): boolean => this.answered.filter(match).length >= count;
    if (done()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(check);
        const sent = this.sent.filter(match).length;
        const answered = this.answered.filter(match).length;
        reject(
          new Error(
            `untilAnswered: wanted ${String(count)} matching answer(s) within ${String(timeoutMs)} ms; ` +
              `${String(sent)} matching command(s) sent, ${String(answered)} answered`,
          ),
        );
      }, timeoutMs);
      const check = (): void => {
        if (!done()) return;
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve();
      };
      this.waiters.add(check);
    });
  }

  /** Methods sent so far, in order. */
  methods(): string[] {
    return this.sent.map((c) => c.method);
  }

  async answer(command: SentCommand): Promise<void> {
    // Answer on a later turn of the event loop, like a real pipe, so timers can fire between
    // commands (a test that retries forever still times out).
    await new Promise((resolve) => setImmediate(resolve));
    if (this.closed) return;
    const handler = this.handlers[command.method];
    try {
      const result = handler === undefined ? {} : await handler(command.params, command.sessionId);
      this.onMessage?.(JSON.stringify({ id: command.id, result, sessionId: command.sessionId }));
    } catch (err) {
      const error =
        err instanceof FakeCdpError
          ? { code: err.code, message: err.message }
          : { code: -32000, message: String(err) };
      this.onMessage?.(JSON.stringify({ id: command.id, error, sessionId: command.sessionId }));
    }
    this.answered.push(command);
    for (const check of [...this.waiters]) check();
  }
}
