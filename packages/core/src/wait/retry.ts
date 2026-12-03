import { formatDuration } from '../format-duration.js';
import {
  FINAL_NOT_INTERACTABLE_REASONS,
  PrismError,
  isKnownErrorCode,
  type ErrorCode,
} from '../driver/errors.js';

/**
 * Pauses between auto-wait attempts, in milliseconds (protocol.md §9.3 step
 * 3): 0, 50, 100, 250, 500, then 500 for every later attempt.
 *
 * @example
 * ```ts
 * import { AUTO_WAIT_BACKOFF_MS } from '@prismtest/core';
 *
 * AUTO_WAIT_BACKOFF_MS.at(-1); // 500: the pause from then on
 * ```
 */
export const AUTO_WAIT_BACKOFF_MS = [0, 50, 100, 250, 500] as const;

/**
 * The pause after failed attempt number `attempt` (1-based).
 *
 * @param attempt - The attempt that just failed, starting at 1.
 * @returns Milliseconds to wait before the next attempt.
 *
 * @example
 * ```ts
 * backoffAfter(1); // 0
 * backoffAfter(4); // 250
 * backoffAfter(9); // 500
 * ```
 */
export function backoffAfter(attempt: number): number {
  return AUTO_WAIT_BACKOFF_MS[attempt - 1] ?? 500;
}

/** Settle requested on every resolving call (protocol.md §9.3 step 1). */
export const RESOLVE_SETTLE = { maxWaitMs: 200, quietMs: 50 } as const;

/**
 * Smallest per-command budget a driver call gets, even when less auto-wait
 * time is left: an agent cannot answer anything useful in a few ms.
 */
export const MIN_CALL_BUDGET_MS = 1_000;

/** Host grace on top of a call's budget before core stops waiting for it (protocol.md §9.5). */
export const HOST_GRACE_MS = 2_000;

/** Budget for the one `tree()` that ranks `nearest` candidates after a timeout. */
export const NEAREST_BUDGET_MS = 500;

/**
 * The `timeoutMs` to send with a driver call when `remainingMs` of auto-wait
 * time is left: the remaining time, but at least {@link MIN_CALL_BUDGET_MS}.
 */
export function callBudget(remainingMs: number): number {
  return Math.max(remainingMs, MIN_CALL_BUDGET_MS);
}

/**
 * {@link callBudget} for the time left until `deadline` (epoch ms), read
 * now. Call it right before each driver call, so a slow earlier call in the
 * same attempt does not inflate the next one's budget.
 */
export function budgetUntil(deadline: number): number {
  return callBudget(Math.max(0, deadline - Date.now()));
}

/** Codes auto-wait retries while time is left (protocol.md §9.3 step 3). */
const RETRY_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'element-not-found',
  'stale-node',
  'stale-snapshot',
  'context-not-found',
  'not-interactable',
  // Drivers handle `busy` themselves (driver-interface.md §3); tolerate one that leaks.
  'busy',
]);

const finalReasons: ReadonlySet<string> = new Set(FINAL_NOT_INTERACTABLE_REASONS);

/**
 * Whether auto-wait may try again after `error`. Known codes follow the §9.3
 * list and the error's own `retryable` flag; `timeout` is retried at most
 * once, and only when the error says it is retryable (a stateless command);
 * unknown codes from newer peers follow their `retryable` flag (§5.2).
 */
export function shouldRetry(error: PrismError, timeoutsSoFar: number): boolean {
  if (error.code === 'timeout') return error.retryable && timeoutsSoFar <= 1;
  if (!isKnownErrorCode(error.code)) return error.retryable;
  if (!RETRY_CODES.has(error.code)) return false;
  if (
    error.code === 'not-interactable' &&
    error.reason !== undefined &&
    finalReasons.has(error.reason)
  ) {
    return false;
  }
  return error.retryable;
}

/**
 * Waits for a driver call, but no longer than `limitMs`, and rejects at once
 * when `signal` aborts (some drivers ignore `signal`). On the limit it
 * rejects with a non-retryable `timeout` naming `call`. The call itself is
 * left running; its late result is ignored.
 */
export function guard<T>(
  promise: Promise<T>,
  call: string,
  limitMs: number,
  signal: AbortSignal | undefined,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new PrismError({
          code: 'timeout',
          message:
            `the driver did not answer ${call} within ${formatDuration(limitMs)} ` +
            '(its budget plus the host grace), so auto-wait stopped waiting. The device, agent or browser ' +
            'may be stuck: check the driver logs.',
          retryable: false,
          details: { call, limitMs },
        }),
      );
    }, limitMs);
    const onAbort = (): void => {
      cleanup();
      reject(
        new PrismError({ code: 'cancelled', message: `${call} was cancelled.`, retryable: false }),
      );
    };
    function cleanup(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    if (signal?.aborted === true) {
      onAbort();
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/** What one attempt produced: a value, or a failure worth retrying. */
export type Attempt<T, F> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: F };

/** What the loop ended with. */
export type PollResult<T, F> =
  | { readonly ok: true; readonly value: T; readonly attempts: number; readonly elapsedMs: number }
  | {
      readonly ok: false;
      readonly failure: F;
      readonly attempts: number;
      readonly elapsedMs: number;
    };

export interface PollOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
  /** What is being waited for, for the `cancelled` message, for example `tap on role=button`. */
  readonly what: string;
}

/** The `cancelled` error auto-wait and `expect` reject with. */
export function cancelledError(
  what: string,
  attempts: number,
  elapsedMs: number,
  signal: AbortSignal | undefined,
): PrismError {
  return new PrismError({
    code: 'cancelled',
    message:
      `${what} was cancelled after ${formatDuration(elapsedMs)} (${attempts} attempt${attempts === 1 ? '' : 's'}): ` +
      'its AbortSignal fired. Nothing more was tried.',
    retryable: false,
    details: { attempts, elapsedMs },
    cause: signal?.reason,
  });
}

// A function, not `signal?.aborted`, so TypeScript does not keep the flag narrowed across awaits.
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Runs `attempt` until it succeeds or the deadline passes, pausing per
 * {@link AUTO_WAIT_BACKOFF_MS}. There is always at least one attempt, and
 * one last attempt at the deadline. `attempt` gets the deadline (epoch ms),
 * so it can budget each driver call with {@link budgetUntil}. An attempt
 * that throws ends the loop with that error (fail fast). An aborted
 * `signal` ends it with `cancelled`, also in the middle of an attempt.
 */
export async function poll<T, F>(
  attempt: (n: number, deadline: number) => Promise<Attempt<T, F>>,
  options: PollOptions,
): Promise<PollResult<T, F>> {
  const { timeoutMs, signal, what } = options;
  const start = Date.now();
  const deadline = start + timeoutMs;
  let attempts = 0;
  for (;;) {
    if (aborted(signal)) throw cancelledError(what, attempts, Date.now() - start, signal);
    attempts++;
    let out: Attempt<T, F>;
    try {
      out = await attempt(attempts, deadline);
    } catch (error) {
      if (aborted(signal)) throw cancelledError(what, attempts, Date.now() - start, signal);
      throw error;
    }
    const now = Date.now();
    if (out.ok) return { ok: true, value: out.value, attempts, elapsedMs: now - start };
    if (aborted(signal)) throw cancelledError(what, attempts, now - start, signal);
    if (now >= deadline) {
      return { ok: false, failure: out.failure, attempts, elapsedMs: now - start };
    }
    const pause = Math.min(backoffAfter(attempts), deadline - now);
    if (pause > 0) await sleep(pause, signal);
  }
}
