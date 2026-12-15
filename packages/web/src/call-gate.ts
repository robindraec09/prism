import { PrismError, isPrismError, type CallOptions } from '@prismtest/core';

import { CdpError } from './cdp/connection.js';
import { maskError } from './mask.js';

/**
 * Converts anything a driver call threw into a `PrismError`: `PrismError`s pass through, a
 * closed CDP connection means the browser went away (`app-crashed`), and any other CDP error is
 * `internal`, with the CDP message kept.
 *
 * @param err - What was thrown.
 * @param cmd - The protocol command name, for example `action.tap`.
 * @returns A `PrismError`.
 *
 * @example
 * ```ts
 * import { toPrismError } from './call-gate.js'; // internal module
 *
 * toPrismError(new Error('boom'), 'tree.get').code; // 'internal'
 * ```
 */
export function toPrismError(err: unknown, cmd: string): PrismError {
  if (isPrismError(err)) return err;
  if (err instanceof CdpError && err.code === -1) {
    return new PrismError({
      code: 'app-crashed',
      message: `${cmd} failed because the browser closed its DevTools connection (${err.detail}). The browser crashed or was closed; launch a new session.`,
      cmd,
      cause: err,
    });
  }
  const detail = err instanceof Error ? err.message : String(err);
  return new PrismError({
    code: 'internal',
    message: `${cmd} failed inside the web driver: ${detail}. This is a Prism bug if it repeats; please report it with the page that triggers it.`,
    cmd,
    cause: err,
  });
}

/**
 * Serialises the calls of one session, applies each call's `timeoutMs` and `signal`, and
 * cancels everything on close (driver-interface.md §3, "Concurrency and closing").
 *
 * A call waits for the one before it, and the wait counts against its own budget. Each call
 * gets an `AbortSignal` that fires on timeout, on the caller's signal and on close; pass it to
 * every CDP command so no new command is sent after the call has failed.
 *
 * Aborting stops waiting, not the page: script already running inside the page (a settle
 * wait, a stability sample, an input event being handled) runs to completion after a timeout
 * or cancellation. The next call on the session still waits for nothing but its own work.
 *
 * @example
 * ```ts
 * import { CallGate } from './call-gate.js'; // internal module
 *
 * const gate = new CallGate();
 * const title = await gate.run('tree.get', { timeoutMs: 1_000 }, 10_000, async (signal) => 'ok');
 * gate.close();
 * ```
 */
export class CallGate {
  private tail: Promise<void> = Promise.resolve();
  private closedError: PrismError | undefined;
  private readonly closeController = new AbortController();

  /** `true` once {@link CallGate.close} or {@link CallGate.fail} was called. */
  get closed(): boolean {
    return this.closedError !== undefined;
  }

  /**
   * Runs `fn` after every earlier call has settled.
   *
   * @param cmd - Protocol command name, for error messages and the `timeout` retry rule.
   * @param options - The caller's `timeoutMs` and `signal`.
   * @param defaultTimeoutMs - Budget when the caller gives none.
   * @param fn - The work; receives the call's abort signal.
   * @param mode - `finishes: 'own-work'` for work that must not be cut off half way (a cookie
   *   batch being undone): the call then settles only when `fn` does, `fn` honours the signal
   *   itself, and a `PrismError` it throws after the abort is kept (it can say what the abort
   *   left behind) instead of being replaced by the plain timeout or cancellation. The next
   *   call waits for it.
   * @returns What `fn` returns.
   * @throws `PrismError` `timeout`, `cancelled`, `session-not-found`, or `fn`'s error converted
   * with {@link toPrismError}; URLs in the message and in `details` are masked (`maskError`).
   */
  run<T>(
    cmd: string,
    options: CallOptions | undefined,
    defaultTimeoutMs: number,
    fn: (signal: AbortSignal) => Promise<T>,
    mode?: { readonly finishes: 'own-work' },
  ): Promise<T> {
    const ownWork = mode?.finishes === 'own-work';
    if (this.closedError !== undefined) return Promise.reject(this.closedError);
    const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs;
    const controller = new AbortController();
    const abort = (reason: PrismError): void => {
      if (!controller.signal.aborted) controller.abort(reason);
    };
    const timer = setTimeout(
      () =>
        abort(
          new PrismError({
            code: 'timeout',
            cmd,
            message: `${cmd} did not finish within ${timeoutMs} ms (including time waiting for earlier calls on this session). The page may be busy or blocked by a dialog; raise timeoutMs if it is just slow.`,
          }),
        ),
      timeoutMs,
    );
    const onCallerAbort = (): void =>
      abort(
        new PrismError({
          code: 'cancelled',
          cmd,
          message: `${cmd} was cancelled by its caller.`,
        }),
      );
    const onClose = (): void => abort(this.closeReason(cmd));
    const callerSignal = options?.signal;
    if (callerSignal?.aborted === true) onCallerAbort();
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    this.closeController.signal.addEventListener('abort', onClose, { once: true });

    const aborted = new Promise<never>((_, reject) => {
      const fail = (): void => reject(controller.signal.reason);
      if (controller.signal.aborted) fail();
      else controller.signal.addEventListener('abort', fail, { once: true });
    });
    aborted.catch(() => undefined);

    const previous = this.tail;
    const result = (async () => {
      await Promise.race([previous, aborted]);
      if (controller.signal.aborted) throw controller.signal.reason;
      return await (ownWork ? fn(controller.signal) : Promise.race([fn(controller.signal), aborted]));
    })()
      .catch((err: unknown) => {
        const kept = ownWork && isPrismError(err);
        throw maskError(
          toPrismError(controller.signal.aborted && !kept ? controller.signal.reason : err, cmd),
        );
      })
      .finally(() => {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', onCallerAbort);
        this.closeController.signal.removeEventListener('abort', onClose);
      });
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Rejects running and queued calls with `cancelled`; later calls reject with
   * `session-not-found`.
   */
  close(): void {
    this.shutDown(
      new PrismError({
        code: 'session-not-found',
        message: 'This browser session is closed. Launch a new session.',
      }),
    );
  }

  /**
   * Like {@link CallGate.close}, for a browser that went away on its own: running calls and
   * every later call reject with `error`.
   */
  fail(error: PrismError): void {
    this.shutDown(error);
  }

  private shutDown(error: PrismError): void {
    if (this.closedError !== undefined) return;
    this.closedError = error;
    this.closeController.abort();
  }

  private closeReason(cmd: string): PrismError {
    const closed = this.closedError;
    if (closed !== undefined && closed.code !== 'session-not-found') return closed;
    return new PrismError({
      code: 'cancelled',
      cmd,
      message: `${cmd} was cancelled because the session was closed.`,
    });
  }
}
