import type { OpenString } from './open-string.js';

/**
 * Error codes defined by protocol 1.1 (protocol.md §6.3). Kept in sync with
 * `KnownErrorCode` in `docs/design/protocol.schema.json` by a unit test.
 *
 * `navigation-failed` (revision 5): a navigation could not load the page
 * because of a network or load failure (DNS, refused connection, TLS, an
 * aborted load). Raised by `navigate` in any `web:*` context; `details.url`
 * (masked with {@link maskUrl}) and `details.errorText` say what was
 * requested and what the browser reported. Not retryable: auto-wait waits
 * for UI state, and waiting for a server to come up belongs in the runner's
 * configuration.
 *
 * `install-failed` (1.1): host-synthesised by install tools when the device
 * refuses an app file; `details.reason` is the platform's code. Agents never
 * send it. Not retryable.
 *
 * @example
 * ```ts
 * import { KNOWN_ERROR_CODES } from '@prismtest/core';
 *
 * KNOWN_ERROR_CODES.includes('stale-node'); // true
 * ```
 */
export const KNOWN_ERROR_CODES = [
  'invalid-request',
  'unknown-command',
  'unsupported',
  'unauthorized',
  'version-mismatch',
  'session-not-found',
  'session-active',
  'busy',
  'cancelled',
  'element-not-found',
  'ambiguous',
  'stale-node',
  'stale-snapshot',
  'not-interactable',
  'context-not-found',
  'navigation-failed',
  'timeout',
  'app-not-running',
  'app-crashed',
  'agent-crashed',
  'install-failed',
  'internal',
] as const;

/**
 * An error code defined by protocol 1.1.
 *
 * @example
 * ```ts
 * import type { KnownErrorCode } from '@prismtest/core';
 *
 * const code: KnownErrorCode = 'element-not-found';
 * ```
 */
export type KnownErrorCode = (typeof KNOWN_ERROR_CODES)[number];

/**
 * An error code. Open string: for an unknown code, rely on the error's
 * `retryable` flag (protocol.md §5.2).
 *
 * @example
 * ```ts
 * import type { ErrorCode } from '@prismtest/core';
 *
 * const code: ErrorCode = 'busy';
 * ```
 */
export type ErrorCode = OpenString<KnownErrorCode>;

/**
 * Reasons for `not-interactable`, in the precedence order drivers use when
 * several checks fail (protocol.md §9.2), followed by three reasons outside
 * that list, none of them retryable:
 *
 * - `outside-within`: the point of a hybrid web action lies outside its
 *   `checks.within` node. Reported before the list, because the host
 *   converted the point wrongly (protocol.md §7.1).
 * - `not-editable` (revision 5): `action.type` resolved its target, or found
 *   a focused element when it has no target, and that node is not a text
 *   field (a checkbox, a button). Reported after re-resolution and
 *   retargeting, before the list, because waiting cannot turn the node into a
 *   text field (protocol.md §7.4, §9.2). A disabled or read-only text field is
 *   `disabled` instead (read-only adds `details.readOnly: true`), and typing
 *   with no target while nothing has focus yet is `element-not-found` with
 *   `details.focused: null`, which is retryable.
 * - `keyboard-unavailable`: only typing produces it (protocol.md §7.4).
 *
 * @example
 * ```ts
 * import { NOT_INTERACTABLE_REASONS } from '@prismtest/core';
 *
 * NOT_INTERACTABLE_REASONS[0]; // 'off-screen': reported first
 * ```
 */
export const NOT_INTERACTABLE_REASONS = [
  'off-screen',
  'not-visible',
  'zero-size',
  'disabled',
  'keyboard-covering',
  'system-alert',
  'obscured',
  'unstable',
  'outside-within',
  'not-editable',
  'keyboard-unavailable',
] as const;

/**
 * A `not-interactable` reason defined by protocol 1.0.
 *
 * @example
 * ```ts
 * import type { KnownNotInteractableReason } from '@prismtest/core';
 *
 * const r: KnownNotInteractableReason = 'obscured';
 * ```
 */
export type KnownNotInteractableReason = (typeof NOT_INTERACTABLE_REASONS)[number];

/**
 * A `not-interactable` reason. Open string.
 *
 * @example
 * ```ts
 * import type { NotInteractableReason } from '@prismtest/core';
 *
 * const r: NotInteractableReason = 'disabled';
 * ```
 */
export type NotInteractableReason = OpenString<KnownNotInteractableReason>;

const knownErrorCodes: ReadonlySet<string> = new Set(KNOWN_ERROR_CODES);

/**
 * Tells whether `code` is defined by protocol 1.0.
 *
 * @param code - Any error code.
 * @returns `true` if `code` is one of {@link KNOWN_ERROR_CODES}.
 *
 * @example
 * ```ts
 * import { isKnownErrorCode } from '@prismtest/core';
 *
 * isKnownErrorCode('timeout'); // true
 * isKnownErrorCode('quota-exceeded'); // false
 * ```
 */
export function isKnownErrorCode(code: string): code is KnownErrorCode {
  return knownErrorCodes.has(code);
}

/**
 * Commands that change no state. A `timeout` on one of them is retryable;
 * on any other command it is not, because the effect may already have
 * happened (protocol.md §6.3, `timeout` row).
 *
 * @example
 * ```ts
 * import { STATELESS_COMMANDS } from '@prismtest/core';
 *
 * STATELESS_COMMANDS.includes('tree.get'); // true
 * ```
 */
export const STATELESS_COMMANDS = [
  'tree.get',
  'element.find',
  'element.hitTest',
  'screen.screenshot',
  'device.info',
  'alert.get',
  'keyboard.state',
  'idle.wait',
] as const;

const statelessCommands: ReadonlySet<string> = new Set(STATELESS_COMMANDS);

/**
 * What {@link defaultRetryable} needs besides the code.
 *
 * @example
 * ```ts
 * import type { RetryContext } from '@prismtest/core';
 *
 * const ctx: RetryContext = { cmd: 'tree.get' };
 * ```
 */
export interface RetryContext {
  /** The `not-interactable` reason, if any. */
  readonly reason?: NotInteractableReason;
  /** The protocol command that failed, for example `tree.get`; decides `timeout`. */
  readonly cmd?: string;
}

/**
 * `not-interactable` reasons that are not retryable (protocol.md §6.3):
 * waiting cannot fix them. Every other known reason is retryable.
 *
 * @example
 * ```ts
 * import { FINAL_NOT_INTERACTABLE_REASONS } from '@prismtest/core';
 *
 * const final: readonly string[] = FINAL_NOT_INTERACTABLE_REASONS;
 * final.includes('not-editable'); // true
 * final.includes('obscured'); // false
 * ```
 */
export const FINAL_NOT_INTERACTABLE_REASONS = [
  'outside-within',
  'not-editable',
  'keyboard-unavailable',
] as const satisfies readonly KnownNotInteractableReason[];

const finalReasons: ReadonlySet<string> = new Set(FINAL_NOT_INTERACTABLE_REASONS);

const retryableByDefault: ReadonlySet<string> = new Set<KnownErrorCode>([
  'busy',
  'element-not-found',
  'stale-node',
  'stale-snapshot',
  'not-interactable',
  'context-not-found',
  'agent-crashed',
]);

/**
 * The `retryable` value protocol.md §6.3 prescribes for an error that a host
 * driver raises itself (agents send their own flag). `not-interactable` is
 * retryable except for the reasons in {@link FINAL_NOT_INTERACTABLE_REASONS}
 * (`outside-within`, `not-editable`, `keyboard-unavailable`).
 * `navigation-failed` is not retryable. `timeout` is retryable
 * only for {@link STATELESS_COMMANDS}, so pass `cmd`; without it, `timeout`
 * is not retryable. Unknown codes return `false`.
 *
 * @param code - The error code.
 * @param context - The `not-interactable` reason and the failed command, if known.
 * @returns Whether the host may retry.
 *
 * @example
 * ```ts
 * import { defaultRetryable } from '@prismtest/core';
 *
 * defaultRetryable('element-not-found'); // true
 * defaultRetryable('not-interactable', { reason: 'keyboard-unavailable' }); // false
 * defaultRetryable('not-interactable', { reason: 'outside-within' }); // false
 * defaultRetryable('not-interactable', { reason: 'not-editable' }); // false
 * defaultRetryable('navigation-failed'); // false
 * defaultRetryable('timeout', { cmd: 'tree.get' }); // true
 * defaultRetryable('timeout', { cmd: 'action.tap' }); // false
 * ```
 */
export function defaultRetryable(code: ErrorCode, context: RetryContext = {}): boolean {
  if (
    code === 'not-interactable' &&
    context.reason !== undefined &&
    finalReasons.has(context.reason)
  ) {
    return false;
  }
  if (code === 'timeout') {
    return context.cmd !== undefined && statelessCommands.has(context.cmd);
  }
  return retryableByDefault.has(code);
}

/**
 * An error object as it travels on the wire (protocol.md §6.2).
 *
 * @example
 * ```ts
 * import type { WireError } from '@prismtest/core';
 *
 * const e: WireError = {
 *   code: 'not-interactable',
 *   message: 'Button "Sign in" is covered by the keyboard. Hide the keyboard first.',
 *   retryable: true,
 *   details: { reason: 'keyboard-covering' },
 * };
 * ```
 */
export interface WireError {
  readonly code: ErrorCode;
  /** One sentence: what was tried, what was found, what to do next. */
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

/**
 * Options for constructing a {@link PrismError}.
 *
 * @example
 * ```ts
 * import type { PrismErrorOptions } from '@prismtest/core';
 *
 * const opts: PrismErrorOptions = {
 *   code: 'unsupported',
 *   message: 'by.css() works in web contexts only; this is the native context. Use by.testId() instead.',
 * };
 * ```
 */
export interface PrismErrorOptions {
  readonly code: ErrorCode;
  /**
   * What was tried, what was found and what to do next (PRD principle 4).
   */
  readonly message: string;
  /** Default: {@link defaultRetryable} for `code`, `reason` and `cmd`. */
  readonly retryable?: boolean;
  /** The protocol command that failed; only used for the default `retryable`. */
  readonly cmd?: string;
  /** For `not-interactable`. Default: `details.reason` when it is a string. */
  readonly reason?: NotInteractableReason;
  /** Structured context, for example `locator`, `nearest`, `expected`/`actual`. */
  readonly details?: Readonly<Record<string, unknown>>;
  /** The underlying error, if any. */
  readonly cause?: unknown;
}

/**
 * The error every driver rejects with. It carries the protocol error code, so
 * core's auto-wait (P0-05) can decide what to retry, and reporters can show
 * structured details.
 *
 * Drivers that talk to an agent convert wire errors with
 * {@link PrismError.fromWire}; drivers that talk to a browser directly raise
 * the same codes (protocol.md §4.5).
 *
 * @example
 * ```ts
 * import { PrismError } from '@prismtest/core';
 *
 * throw new PrismError({
 *   code: 'not-interactable',
 *   reason: 'disabled',
 *   message: 'Button "Pay" is disabled. Wait for the form to be valid, or check the test data.',
 * });
 * ```
 */
export class PrismError extends Error {
  override readonly name = 'PrismError';
  /** Protocol error code (protocol.md §6.3). */
  readonly code: ErrorCode;
  /** Whether the host may retry the failed call. */
  readonly retryable: boolean;
  /** The `not-interactable` reason, when there is one. */
  readonly reason: NotInteractableReason | undefined;
  /** Structured details; empty object when none were given. */
  readonly details: Readonly<Record<string, unknown>>;

  /**
   * @param options - Code, message and optional details.
   *
   * @example
   * ```ts
   * import { PrismError } from '@prismtest/core';
   *
   * const err = new PrismError({ code: 'ambiguous', message: '2 buttons match "OK". Add nth or a scope.' });
   * err.retryable; // false
   * ```
   */
  constructor(options: PrismErrorOptions) {
    super(options.message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = options.code;
    this.details = options.details ?? {};
    const detailReason = this.details['reason'];
    this.reason = options.reason ?? (typeof detailReason === 'string' ? detailReason : undefined);
    this.retryable =
      options.retryable ??
      defaultRetryable(this.code, {
        ...(this.reason === undefined ? {} : { reason: this.reason }),
        ...(options.cmd === undefined ? {} : { cmd: options.cmd }),
      });
  }

  /**
   * Builds a `PrismError` from a wire error, keeping the agent's `retryable`
   * flag and lifting `details.reason`.
   *
   * @param error - The `error` object of a failed response.
   * @returns The equivalent `PrismError`.
   *
   * @example
   * ```ts
   * import { PrismError } from '@prismtest/core';
   *
   * const err = PrismError.fromWire({
   *   code: 'not-interactable',
   *   message: 'Button "Sign in" is covered by the keyboard. Hide the keyboard first.',
   *   retryable: true,
   *   details: { reason: 'keyboard-covering' },
   * });
   * err.reason; // 'keyboard-covering'
   * ```
   */
  static fromWire(error: WireError): PrismError {
    return new PrismError({
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      ...(error.details === undefined ? {} : { details: error.details }),
    });
  }

  /**
   * Converts the error back to its wire shape, for traces and reports. A
   * `reason` given in the constructor options is written to
   * `details.reason`, so `PrismError.fromWire(err.toJSON())` gives back an
   * equivalent error.
   *
   * @returns The wire error.
   *
   * @example
   * ```ts
   * import { PrismError } from '@prismtest/core';
   *
   * JSON.stringify(new PrismError({ code: 'busy', message: 'Agent busy with r-12 for 4 s. Retrying when it is free.' }));
   * // {"code":"busy","message":"…","retryable":true,"details":{}}
   * ```
   */
  toJSON(): WireError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      details:
        this.reason === undefined || this.details['reason'] === this.reason
          ? this.details
          : { ...this.details, reason: this.reason },
    };
  }
}

/**
 * Error codes core raises on the host and that never travel on the wire, so
 * they are not in {@link KNOWN_ERROR_CODES} or the protocol schema
 * (protocol.md §6.3, host-only codes). Pending maintainer confirmation.
 *
 * - `ASSERTION_FAILED` (`assertion-failed`): a retrying `expect` matcher did
 *   not pass before its timeout. Raised as {@link PrismAssertionError}.
 *
 * @example
 * ```ts
 * import { HOST_ERROR_CODES, isPrismError } from '@prismtest/core';
 *
 * declare const err: unknown;
 * if (isPrismError(err, HOST_ERROR_CODES.ASSERTION_FAILED)) {
 *   // a test assertion failed, not the driver
 * }
 * ```
 */
export const HOST_ERROR_CODES = {
  ASSERTION_FAILED: 'assertion-failed',
} as const;

/**
 * A host-only error code (see {@link HOST_ERROR_CODES}).
 *
 * @example
 * ```ts
 * import type { HostErrorCode } from '@prismtest/core';
 *
 * const code: HostErrorCode = 'assertion-failed';
 * ```
 */
export type HostErrorCode = (typeof HOST_ERROR_CODES)[keyof typeof HOST_ERROR_CODES];

/**
 * Options for a {@link PrismAssertionError}.
 *
 * @example
 * ```ts
 * import type { PrismAssertionErrorOptions } from '@prismtest/core';
 *
 * const opts: PrismAssertionErrorOptions = {
 *   message: 'expect(testId="total").toHaveText("Paid") failed after 5.0s.',
 *   matcher: 'toHaveText',
 *   negated: false,
 *   expected: 'Paid',
 *   actual: 'Pending',
 * };
 * ```
 */
export interface PrismAssertionErrorOptions {
  readonly message: string;
  /** Matcher name, for example `toHaveText`. */
  readonly matcher: string;
  /** `true` for `.not` matchers. */
  readonly negated: boolean;
  /** What the matcher wanted, in a form reporters can diff (string, number, RegExp source). */
  readonly expected: unknown;
  /** What it last observed; `undefined` when nothing could be observed. */
  readonly actual: unknown;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

/**
 * A failed retrying assertion: code `assertion-failed`
 * ({@link HOST_ERROR_CODES}), never retryable. `expected` and `actual` let
 * reporters show a diff. It is a {@link PrismError}, so `isPrismError`
 * recognises it.
 *
 * @example
 * ```ts
 * import { PrismAssertionError } from '@prismtest/core';
 *
 * try {
 *   await expect(session, by.testId('total')).toHaveText('Paid');
 * } catch (err) {
 *   if (err instanceof PrismAssertionError) console.log(err.expected, err.actual);
 * }
 * ```
 */
export class PrismAssertionError extends PrismError {
  /** Matcher name, for example `toHaveText`. */
  readonly matcher: string;
  /** `true` for `.not` matchers. */
  readonly negated: boolean;
  /** What the matcher wanted. */
  readonly expected: unknown;
  /** What it last observed; `undefined` when nothing could be observed. */
  readonly actual: unknown;

  /**
   * @param options - Message, matcher, expected and actual values.
   *
   * @example
   * ```ts
   * import { PrismAssertionError } from '@prismtest/core';
   *
   * const err = new PrismAssertionError({
   *   message: 'Expected 3 elements, found 2.', matcher: 'toHaveCount', negated: false, expected: 3, actual: 2,
   * });
   * err.code; // 'assertion-failed'
   * ```
   */
  constructor(options: PrismAssertionErrorOptions) {
    super({
      code: HOST_ERROR_CODES.ASSERTION_FAILED,
      message: options.message,
      retryable: false,
      details: {
        matcher: options.matcher,
        negated: options.negated,
        ...options.details,
      },
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    });
    this.matcher = options.matcher;
    this.negated = options.negated;
    this.expected = options.expected;
    this.actual = options.actual;
  }
}

/**
 * Tells whether `value` is a {@link PrismError}, optionally with a given code.
 * Also recognises errors from another copy of `@prismtest/core` (for example
 * an ESM and a CommonJS copy in one process), where `instanceof` fails.
 *
 * @param value - Anything caught.
 * @param code - If given, the error must also have this code.
 * @returns `true` if `value` is a matching `PrismError`.
 *
 * @example
 * ```ts
 * import { isPrismError } from '@prismtest/core';
 *
 * try {
 *   await session.tap({ locator: { kind: 'text', text: 'OK' } });
 * } catch (err) {
 *   if (isPrismError(err, 'element-not-found')) {
 *     // retry later
 *   } else {
 *     throw err;
 *   }
 * }
 * ```
 */
export function isPrismError(value: unknown, code?: ErrorCode): value is PrismError {
  const isOne =
    value instanceof PrismError ||
    (value instanceof Error &&
      value.name === 'PrismError' &&
      typeof (value as Partial<PrismError>).code === 'string' &&
      typeof (value as Partial<PrismError>).retryable === 'boolean');
  return isOne && (code === undefined || (value as PrismError).code === code);
}
