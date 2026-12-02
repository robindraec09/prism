import type { ActionResult, Checks, NodeTarget, TypeMode, TypeResult } from '../driver/actions.js';
import type { DriverSession } from '../driver/driver.js';
import { PrismError, isPrismError, type WireError } from '../driver/errors.js';
import type { Point } from '../driver/geometry.js';
import type { Locator } from '../driver/locator.js';
import type { NodeMatch } from '../driver/tree.js';
import { formatDuration } from '../format-duration.js';
import { findElements, type FindElementsResult } from '../locator/find.js';
import { describeLocator } from '../locator/match.js';
import { checkTimeout, getAutoWaitDefaults } from './config.js';
import { describeNode, nearestInSession, type NearestCandidate } from './nearest.js';
import { RESOLVE_SETTLE, poll, shouldRetry, type Attempt } from './retry.js';

/**
 * Tap (click on web). `offset` is relative to the node's top-left; default
 * the centre of its on-screen part.
 *
 * @example
 * ```ts
 * import type { TapAction } from '@prismtest/core';
 *
 * const a: TapAction = { kind: 'tap', offset: { x: 4, y: 4 } };
 * ```
 */
export interface TapAction {
  readonly kind: 'tap' | 'doubleTap' | 'hover';
  readonly offset?: Point;
}

/**
 * Long press, default 800 ms.
 *
 * @example
 * ```ts
 * import type { LongPressAction } from '@prismtest/core';
 *
 * const a: LongPressAction = { kind: 'longPress', durationMs: 1200 };
 * ```
 */
export interface LongPressAction {
  readonly kind: 'longPress';
  readonly durationMs?: number;
}

/**
 * Clears a text field.
 *
 * @example
 * ```ts
 * import type { ClearAction } from '@prismtest/core';
 *
 * const a: ClearAction = { kind: 'clear' };
 * ```
 */
export interface ClearAction {
  readonly kind: 'clear';
}

/**
 * Sets a slider, spin button or picker wheel.
 *
 * @example
 * ```ts
 * import type { SetValueAction } from '@prismtest/core';
 *
 * const a: SetValueAction = { kind: 'setValue', value: 0.5 };
 * ```
 */
export interface SetValueAction {
  readonly kind: 'setValue';
  readonly value: number | string;
}

/**
 * Types text. `secret: true` keeps the text out of logs, traces and errors;
 * it is implied when the target is a password field. Auto-wait's own error
 * messages never quote the text either way.
 *
 * @example
 * ```ts
 * import type { TypeAction } from '@prismtest/core';
 *
 * const a: TypeAction = { kind: 'type', text: 'ada@example.com', mode: 'replace' };
 * ```
 */
export interface TypeAction {
  readonly kind: 'type';
  readonly text: string;
  readonly mode?: TypeMode;
  readonly secret?: boolean;
}

/**
 * An action {@link act} can perform. Plain data, like locators, so traces
 * and reports can record it.
 *
 * @example
 * ```ts
 * import type { AutoWaitAction } from '@prismtest/core';
 *
 * const actions: AutoWaitAction[] = [{ kind: 'tap' }, { kind: 'type', text: 'hello' }];
 * ```
 */
export type AutoWaitAction =
  | TapAction
  | LongPressAction
  | ClearAction
  | SetValueAction
  | TypeAction;

/**
 * What {@link act} resolves with: a `TypeResult` for `type`, else an
 * `ActionResult`.
 *
 * @example
 * ```ts
 * import type { ActOutcome, TypeAction } from '@prismtest/core';
 *
 * type R = ActOutcome<TypeAction>; // TypeResult
 * ```
 */
export type ActOutcome<A extends AutoWaitAction> = A extends TypeAction ? TypeResult : ActionResult;

/**
 * Per-call auto-wait options.
 *
 * `timeoutMs` here is the auto-wait budget for the whole action, retries
 * included. It is not the driver's per-command `CallOptions.timeoutMs`,
 * which keeps the driver's default.
 *
 * @example
 * ```ts
 * import type { AutoWaitOptions } from '@prismtest/core';
 *
 * const opts: AutoWaitOptions = { timeoutMs: 2_000, signal: AbortSignal.timeout(30_000) };
 * ```
 */
export interface AutoWaitOptions {
  /** Default: `getAutoWaitDefaults().actionTimeoutMs` (10 s) for actions, `expectTimeoutMs` (5 s) for `expect`. */
  readonly timeoutMs?: number;
  /** Aborting stops waiting and rejects with `cancelled`. */
  readonly signal?: AbortSignal;
}

/** The checks auto-wait asks the driver to run before every action (protocol.md §9.3). */
function checksFor(stableMs: number): Checks {
  return { visible: true, enabled: true, onScreen: true, unobscured: true, stableMs };
}

const VERB: Record<AutoWaitAction['kind'], string> = {
  tap: 'tap',
  doubleTap: 'double tap',
  hover: 'hover',
  longPress: 'long press',
  clear: 'clear',
  setValue: 'set value',
  type: 'type',
};

type Invoke = (
  target: NodeTarget | undefined,
  checks: Checks | undefined,
  secret: boolean,
  signal: AbortSignal | undefined,
) => Promise<ActionResult>;

function unsupported(session: DriverSession, kind: string, what: string): PrismError {
  return new PrismError({
    code: 'unsupported',
    message:
      `${what}: this ${session.info.platform} driver does not implement ${kind}. ` +
      'Use another action, or a driver that supports it.',
    retryable: false,
    details: { feature: kind, platform: session.info.platform },
  });
}

/** Picks the driver method for `action`, failing at once with `unsupported` when it is missing. */
function invokerFor(session: DriverSession, action: AutoWaitAction, what: string): Invoke {
  const sig = (signal: AbortSignal | undefined) => (signal === undefined ? {} : { signal });
  const chk = (checks: Checks | undefined) => (checks === undefined ? {} : { checks });
  const need = <F>(fn: F | undefined, name: string): F => {
    if (fn === undefined) throw unsupported(session, name, what);
    return fn;
  };
  // act() rejects a missing locator for every action but `type` before calling this.
  const node = (target: NodeTarget | undefined): NodeTarget => target as NodeTarget;
  switch (action.kind) {
    case 'tap':
    case 'doubleTap':
    case 'hover': {
      const fn = action.kind === 'tap' ? session.tap : need(session[action.kind], action.kind);
      const offset = action.offset === undefined ? {} : { offset: action.offset };
      return (target, checks, _secret, signal) =>
        fn(node(target), { ...offset, ...chk(checks), ...sig(signal) });
    }
    case 'longPress': {
      const fn = need(session.longPress, 'longPress');
      const duration = action.durationMs === undefined ? {} : { durationMs: action.durationMs };
      return (target, checks, _secret, signal) =>
        fn(node(target), { ...duration, ...chk(checks), ...sig(signal) });
    }
    case 'clear': {
      const fn = need(session.clear, 'clear');
      return (target, checks, _secret, signal) =>
        fn(node(target), { ...chk(checks), ...sig(signal) });
    }
    case 'setValue': {
      const fn = need(session.setValue, 'setValue');
      return (target, checks, _secret, signal) =>
        fn(node(target), action.value, { ...chk(checks), ...sig(signal) });
    }
    case 'type': {
      const fn = need(session.type, 'type');
      const mode = action.mode === undefined ? {} : { mode: action.mode };
      return (target, checks, secret, signal) =>
        fn(target, action.text, {
          ...mode,
          ...(secret ? { secret } : {}),
          ...chk(checks),
          ...sig(signal),
        });
    }
  }
}

/** Why an attempt did not act. */
type Failure =
  | { readonly kind: 'no-match'; readonly found: FindElementsResult }
  | { readonly kind: 'error'; readonly error: PrismError; readonly match?: NodeMatch };

/** Replaces every occurrence of `secret` in the JSON form of `value` with `***`. */
function redact<T>(value: T, secret: string | undefined): T {
  if (secret === undefined || secret === '') return value;
  const json = JSON.stringify(value);
  if (json === undefined || !json.includes(JSON.stringify(secret).slice(1, -1))) return value;
  return JSON.parse(json.split(JSON.stringify(secret).slice(1, -1)).join('***')) as T;
}

function redactError(error: PrismError, secret: string | undefined): PrismError {
  const wire = error.toJSON();
  const clean = redact(wire, secret);
  if (clean === wire) return error;
  return new PrismError({
    code: clean.code,
    message: clean.message,
    retryable: clean.retryable,
    details: clean.details ?? {},
  });
}

function ambiguous(what: string, locator: Locator, found: FindElementsResult): PrismError {
  const listed = found.matches.map((m) => `${describeNode(m.node)} at [${m.path.join(', ')}]`);
  const more = found.total > listed.length ? `, and ${found.total - listed.length} more` : '';
  return new PrismError({
    code: 'ambiguous',
    message:
      `${what}: ${describeLocator(locator)} matched ${found.total} elements (${listed.join('; ')}${more}), ` +
      'but an action needs exactly one. Make the locator specific: add nth, a filter, a within() scope, or use by.testId().',
    retryable: false,
    details: {
      locator,
      total: found.total,
      ...(found.snapshotId === undefined ? {} : { snapshotId: found.snapshotId }),
      matches: found.matches.map((m) => ({
        nodeId: m.node.id,
        role: m.node.role,
        name: m.node.name,
        testId: m.node.testId,
        path: m.path,
      })),
    },
  });
}

/** Wraps a fail-fast error with what was being done, keeping its code and reason. */
function failFast(what: string, error: PrismError, locator: Locator | undefined): PrismError {
  return new PrismError({
    code: error.code,
    message: `${what} failed: ${error.message}`,
    retryable: false,
    ...(error.reason === undefined ? {} : { reason: error.reason }),
    details: {
      ...error.details,
      ...(locator === undefined ? {} : { locator }),
      lastError: error.toJSON(),
    },
    cause: error,
  });
}

const REASON_TEXT: Readonly<Record<string, string>> = {
  'off-screen': 'off-screen',
  'not-visible': 'not visible',
  'zero-size': 'zero-sized',
  disabled: 'disabled',
  'keyboard-covering': 'covered by the on-screen keyboard',
  'system-alert': 'behind a system alert',
  obscured: 'covered by another element',
  unstable: 'still moving',
};

const REASON_HINT: Readonly<Record<string, string>> = {
  'off-screen':
    'Phase 0 cannot scroll elements into view (scrollIntoView arrives in phase 1), so auto-wait only waited for it to appear on screen. Scroll it on screen first, for example by swiping its container, then act.',
  'not-visible':
    'Wait for the screen that shows it, or check that the locator points at the visible copy.',
  'zero-size': 'It has no size, often because it is collapsed or still loading.',
  disabled: 'Wait for the form or app state that enables it, or check the test data.',
  'keyboard-covering':
    'Phase 0 cannot hide the keyboard automatically (keyboard.hide arrives in phase 1). Dismiss it first, for example with a back or return key.',
  'system-alert': 'Accept or dismiss the system alert first.',
  obscured: 'Close the overlay, dialog or banner on top of it first.',
  unstable:
    'An animation kept moving it. Wait for the animation to finish or disable animations on the device.',
};

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function nearestText(nearest: readonly NearestCandidate[]): string {
  if (nearest.length === 0) return '';
  return ` Closest: ${nearest.map((c) => `${describeNode({ ...c, text: null })} (score ${c.score})`).join(', ')}.`;
}

function nodeFacts(match: NodeMatch | undefined): Record<string, unknown> {
  if (match === undefined) return {};
  const n = match.node;
  return {
    match: {
      nodeId: n.id,
      role: n.role,
      name: n.name,
      testId: n.testId,
      visible: n.visible,
      onScreen: n.onScreen,
      enabled: n.enabled,
      bounds: n.bounds,
    },
  };
}

async function timeoutError(
  session: DriverSession,
  what: string,
  locator: Locator | undefined,
  failure: Failure,
  attempts: number,
  elapsedMs: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<PrismError> {
  const waited = `within ${formatDuration(timeoutMs)} (${plural(attempts, 'attempt')})`;
  const common = {
    timedOut: true,
    timeoutMs,
    elapsedMs,
    attempts,
    ...(locator === undefined ? {} : { locator }),
  };

  if (failure.kind === 'no-match') {
    const nearest = locator === undefined ? [] : await nearestInSession(session, locator, signal);
    const desc = locator === undefined ? 'the target' : describeLocator(locator);
    return new PrismError({
      code: 'element-not-found',
      message:
        `${what} failed: nothing matched ${desc} ${waited}; the last search covered ` +
        `${plural(failure.found.searched, 'node')}${failure.found.truncated ? ' of a truncated tree' : ''}.` +
        `${nearestText(nearest)} Check the locator, or make sure the test reaches the screen that shows it.`,
      retryable: false,
      details: {
        ...common,
        found: 0,
        searched: failure.found.searched,
        truncated: failure.found.truncated,
        ...(nearest.length === 0 ? {} : { nearest }),
      },
    });
  }

  const { error, match } = failure;
  const lastError: WireError = error.toJSON();
  if (error.code === 'element-not-found' && error.details['focused'] === null) {
    // No locator and no candidates to rank: nothing had focus (protocol.md §6.3, §7.4).
    return new PrismError({
      code: 'element-not-found',
      message:
        `${what} failed: nothing had input focus ${waited}, so there was nothing to type into. ` +
        'Tap the text field first, or pass its locator so auto-wait targets it.',
      retryable: false,
      details: { ...common, focused: null, lastError },
    });
  }

  const found = match === undefined ? 'the element' : describeNode(match.node);
  if (error.code === 'not-interactable') {
    const reason = error.reason ?? 'unknown';
    const state =
      reason === 'disabled' && error.details['readOnly'] === true
        ? 'read-only'
        : (REASON_TEXT[reason] ?? `not interactable (${reason})`);
    const hint = REASON_HINT[reason] ?? '';
    return new PrismError({
      code: 'not-interactable',
      reason,
      message:
        `${what} failed: found ${found} but it stayed ${state} ${waited}. ` +
        `Last check: ${error.message}${hint === '' ? '' : ` ${hint}`}`,
      retryable: false,
      details: {
        ...common,
        ...nodeFacts(match),
        ...(reason === 'off-screen' ? { scrollIntoView: 'unavailable in phase 0' } : {}),
        lastError,
      },
    });
  }

  return new PrismError({
    code: error.code,
    message:
      `${what} failed: still failing after ${formatDuration(timeoutMs)} (${plural(attempts, 'attempt')}); ` +
      `the last attempt ended with ${error.code}: ${error.message}`,
    retryable: false,
    ...(error.reason === undefined ? {} : { reason: error.reason }),
    details: { ...common, ...nodeFacts(match), lastError },
  });
}

/**
 * Performs an action with auto-wait (CORE-5, protocol.md §9.3, phase 0
 * two-round-trip path). Until the timeout, each attempt:
 *
 * 1. Resolves `locator` again with `findElements` (settle 200 ms / quiet
 *    50 ms), so a re-rendered element is found afresh. Scope with a
 *    `within` locator, never with a node from an earlier attempt.
 * 2. Waits when nothing matches; fails at once with `ambiguous` when more
 *    than one element matches (strictness).
 * 3. Calls the driver on the matched node with the checks visible, enabled,
 *    onScreen, unobscured and `stableMs` (0 when the resolving call settled,
 *    else 50). The driver runs them once and answers `not-interactable`
 *    with a reason instead of acting.
 * 4. Retries `element-not-found`, `stale-node`, `stale-snapshot`,
 *    `context-not-found` and `not-interactable` (except `not-editable`,
 *    `outside-within`, `keyboard-unavailable`), after a pause of 0, 50, 100,
 *    250, 500 ms, then every 500 ms. A retryable `timeout` is retried once.
 *    Anything else fails at once.
 *
 * Phase 0 has no `scrollIntoView` or `keyboard.hide`: an `off-screen` or
 * `keyboard-covering` element is retried like any other check until the
 * timeout, and the error then says so.
 *
 * With `locator` `undefined`, only `type` is allowed: it types into the
 * focused element, without checks, and waits while nothing has focus
 * (`element-not-found` with `details.focused: null`).
 *
 * On timeout it rejects with the last failure's code (`element-not-found`,
 * with `details.nearest` candidates from one fresh snapshot; or
 * `not-interactable` with its `reason`; …), `retryable: false`, and a
 * message naming the action, the locator, the time waited, what was found
 * and what to do. Auto-wait's own messages never quote the typed text, and
 * secret text (`secret: true`, or a password field) is replaced by `***`
 * wherever a driver error repeats it.
 *
 * @param session - A driver session.
 * @param locator - What to act on; `undefined` only for `type` (focused element).
 * @param action - What to do, for example `{ kind: 'tap' }`.
 * @param options - `timeoutMs` (default `getAutoWaitDefaults().actionTimeoutMs`, 10 s) and `signal`.
 * @returns The driver's result.
 * @throws PrismError as described above; `cancelled` when `signal` aborts;
 *   `unsupported` when the driver lacks the action; `invalid-request` for a
 *   missing locator on an action other than `type`, or a bad timeout.
 *
 * @example
 * ```ts
 * import { act, by, type DriverSession } from '@prismtest/core';
 *
 * declare const session: DriverSession;
 * await act(session, by.role('button', { name: 'Sign in' }), { kind: 'tap' });
 * await act(session, by.label('Email'), { kind: 'type', text: 'ada@example.com' }, { timeoutMs: 3_000 });
 * await act(session, undefined, { kind: 'type', text: 'hello' }); // into the focused field
 * ```
 */
export async function act<A extends AutoWaitAction>(
  session: DriverSession,
  locator: Locator | undefined,
  action: A,
  options: AutoWaitOptions = {},
): Promise<ActOutcome<A>> {
  const timeoutMs = checkTimeout(
    options.timeoutMs ?? getAutoWaitDefaults().actionTimeoutMs,
    'timeoutMs',
  );
  const { signal } = options;
  const verb = VERB[action.kind];
  const what =
    locator === undefined
      ? `${verb} into the focused element`
      : `${verb} on ${describeLocator(locator)}`;
  if (locator === undefined && action.kind !== 'type') {
    throw new PrismError({
      code: 'invalid-request',
      message: `${verb} needs a locator; only type can act on the focused element. Pass a locator, for example by.testId('…').`,
      retryable: false,
    });
  }
  const invoke = invokerFor(session, action, what);
  const typed = action.kind === 'type' ? action.text : undefined;
  let timeouts = 0;
  let secretText: string | undefined =
    action.kind === 'type' && action.secret === true ? typed : undefined;

  const onError = (error: unknown, match?: NodeMatch): Attempt<ActionResult, Failure> => {
    if (!isPrismError(error)) throw error;
    const clean = redactError(error, secretText);
    if (error.code === 'timeout') timeouts++;
    // An abort shows up as whatever the driver rejected with; poll() turns it into `cancelled`.
    if (signal?.aborted === true || shouldRetry(error, timeouts)) {
      return {
        ok: false,
        failure: { kind: 'error', error: clean, ...(match === undefined ? {} : { match }) },
      };
    }
    throw failFast(what, clean, locator);
  };

  const attempt = async (): Promise<Attempt<ActionResult, Failure>> => {
    if (locator === undefined) {
      try {
        return {
          ok: true,
          value: await invoke(undefined, undefined, secretText !== undefined, signal),
        };
      } catch (error) {
        return onError(error);
      }
    }
    let found: FindElementsResult;
    try {
      found = await findElements(session, locator, {
        max: 5,
        settle: RESOLVE_SETTLE,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      return onError(error);
    }
    const match = found.matches[0];
    if (found.total === 0 || match === undefined || found.snapshotId === undefined) {
      return { ok: false, failure: { kind: 'no-match', found } };
    }
    if (found.total > 1) throw ambiguous(what, locator, found);
    if (match.node.password && typed !== undefined) secretText = typed;
    const target: NodeTarget = { node: { snapshotId: found.snapshotId, nodeId: match.node.id } };
    const stableMs = found.idle?.settled === true ? 0 : 50;
    try {
      return {
        ok: true,
        value: await invoke(target, checksFor(stableMs), secretText !== undefined, signal),
      };
    } catch (error) {
      return onError(error, match);
    }
  };

  const result = await poll<ActionResult, Failure>(attempt, { timeoutMs, signal, what });
  if (result.ok) return result.value as ActOutcome<A>;
  throw await timeoutError(
    session,
    what,
    locator,
    result.failure,
    result.attempts,
    result.elapsedMs,
    timeoutMs,
    signal,
  );
}
