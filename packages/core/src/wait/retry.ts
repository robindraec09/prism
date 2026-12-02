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

/** The pause after failed attempt number `attempt` (1-based). */
export function backoffAfter(attempt: number): number {
  return AUTO_WAIT_BACKOFF_MS[attempt - 1] ?? 500;
}

/** Settle requested on every resolving call (protocol.md §9.3 step 1). */
export const RESOLVE_SETTLE = { maxWaitMs: 200, quietMs: 50 } as const;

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

function cancelled(
  what: string,
  attempts: number,
  elapsedMs: number,
  signal: AbortSignal,
): PrismError {
  return new PrismError({
    code: 'cancelled',
    message:
      `${what} was cancelled after ${formatDuration(elapsedMs)} (${attempts} attempt${attempts === 1 ? '' : 's'}): ` +
      'its AbortSignal fired. Nothing more was tried.',
    retryable: false,
    details: { attempts, elapsedMs },
    cause: signal.reason,
  });
}

function aborted(signal: AbortSignal): boolean {
  return signal.aborted;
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
 * one last attempt at the deadline. An attempt that throws ends the loop
 * with that error (fail fast). An aborted `signal` ends it with `cancelled`.
 */
export async function poll<T, F>(
  attempt: (n: number) => Promise<Attempt<T, F>>,
  options: PollOptions,
): Promise<PollResult<T, F>> {
  const { timeoutMs, signal, what } = options;
  const start = Date.now();
  const deadline = start + timeoutMs;
  let attempts = 0;
  for (;;) {
    if (signal !== undefined && aborted(signal)) {
      throw cancelled(what, attempts, Date.now() - start, signal);
    }
    attempts++;
    const out = await attempt(attempts);
    const now = Date.now();
    if (out.ok) return { ok: true, value: out.value, attempts, elapsedMs: now - start };
    // The attempt awaited: re-read the flag (a plain property read would stay narrowed).
    if (signal !== undefined && aborted(signal))
      throw cancelled(what, attempts, now - start, signal);
    if (now >= deadline)
      return { ok: false, failure: out.failure, attempts, elapsedMs: now - start };
    const pause = Math.min(backoffAfter(attempts), deadline - now);
    if (pause > 0) await sleep(pause, signal);
  }
}
