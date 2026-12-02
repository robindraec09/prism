import type { DriverSession } from '../driver/driver.js';
import { PrismError, isPrismError } from '../driver/errors.js';
import type { Locator } from '../driver/locator.js';
import type { MatchedNode } from '../driver/tree.js';
import { formatDuration } from '../format-duration.js';
import { findElements, type FindElementsResult } from '../locator/find.js';
import { describeLocator } from '../locator/match.js';
import { foldCase, normaliseText } from '../locator/text.js';
import type { AutoWaitOptions } from './act.js';
import { checkTimeout, getAutoWaitDefaults } from './config.js';
import { describeNode } from './nearest.js';
import { RESOLVE_SETTLE, poll, shouldRetry, type Attempt } from './retry.js';

/**
 * A locator bound to the session it is looked up in. `expect` accepts one;
 * `app.find()` (P0-18) will return one.
 *
 * @example
 * ```ts
 * import { by, type BoundLocator, type DriverSession } from '@prismtest/core';
 *
 * declare const session: DriverSession;
 * const pay: BoundLocator = { session, locator: by.role('button', { name: 'Pay' }) };
 * ```
 */
export interface BoundLocator {
  readonly session: DriverSession;
  readonly locator: Locator;
}

/**
 * Options for every matcher: `timeoutMs` (default
 * `getAutoWaitDefaults().expectTimeoutMs`, 5 s) and `signal`.
 *
 * @example
 * ```ts
 * import type { ExpectOptions } from '@prismtest/core';
 *
 * const opts: ExpectOptions = { timeoutMs: 1_000 };
 * ```
 */
export type ExpectOptions = AutoWaitOptions;

/**
 * Options for text matchers. With a string, `exact` (default `true`)
 * compares the whole normalised string, case-sensitively; `exact: false`
 * checks for a case-insensitive substring, like locators do. Text is
 * normalised as in protocol.md §3.4 (whitespace collapsed and trimmed).
 *
 * @example
 * ```ts
 * import type { TextExpectOptions } from '@prismtest/core';
 *
 * const opts: TextExpectOptions = { exact: false, timeoutMs: 2_000 };
 * ```
 */
export interface TextExpectOptions extends ExpectOptions {
  readonly exact?: boolean;
}

/**
 * Retrying assertions on a locator (CORE-6). Every matcher polls until it
 * passes or its timeout expires, re-resolving the locator each time. The
 * element matchers (`toBeVisible`, `toBeEnabled`, `toHaveText`,
 * `toHaveValue`) are strict: more than one match fails at once with
 * `ambiguous`. `toBeVisible` counts no match as hidden; the others need
 * the element to exist, also under `not`.
 *
 * Failures reject with a `PrismError` whose code is `assertion-failed`
 * (host only, never on the wire), and whose `details` carry `expected`,
 * `received` and the last snapshot's facts.
 *
 * @example
 * ```ts
 * import { by, expect, type DriverSession } from '@prismtest/core';
 *
 * declare const session: DriverSession;
 * await expect(session, by.text('Order placed')).toBeVisible();
 * await expect(session, by.role('button', { name: 'Pay' })).not.toBeEnabled({ timeoutMs: 1_000 });
 * ```
 */
export interface LocatorAssertions {
  /** The same matchers, negated. */
  readonly not: LocatorAssertions;
  /**
   * Exactly one element matches and it is `visible`.
   *
   * @example
   * ```ts
   * await expect(session, by.text('Welcome')).toBeVisible();
   * ```
   */
  readonly toBeVisible: (options?: ExpectOptions) => Promise<void>;
  /**
   * Nothing matches, or the one match is not `visible`. Same as `not.toBeVisible()`.
   *
   * @example
   * ```ts
   * await expect(session, by.role('progressbar')).toBeHidden();
   * ```
   */
  readonly toBeHidden: (options?: ExpectOptions) => Promise<void>;
  /**
   * Exactly one element matches and it is `enabled`.
   *
   * @example
   * ```ts
   * await expect(session, by.role('button', { name: 'Pay' })).toBeEnabled();
   * ```
   */
  readonly toBeEnabled: (options?: ExpectOptions) => Promise<void>;
  /**
   * Exactly one element matches and its text (`text`, else `name`) matches.
   *
   * @example
   * ```ts
   * await expect(session, by.testId('total')).toHaveText('€42.00');
   * await expect(session, by.testId('status')).toHaveText(/paid/i);
   * ```
   */
  readonly toHaveText: (expected: string | RegExp, options?: TextExpectOptions) => Promise<void>;
  /**
   * Exactly one element matches and its `value` matches. A password field's
   * value cannot be read and never matches.
   *
   * @example
   * ```ts
   * await expect(session, by.label('Email')).toHaveValue('ada@example.com');
   * ```
   */
  readonly toHaveValue: (expected: string | RegExp, options?: TextExpectOptions) => Promise<void>;
  /**
   * The locator matches exactly `count` elements.
   *
   * @example
   * ```ts
   * await expect(session, by.role('listitem')).toHaveCount(3);
   * ```
   */
  readonly toHaveCount: (count: number, options?: ExpectOptions) => Promise<void>;
}

/** One evaluation of a matcher on a fresh find result. */
interface Verdict {
  /** `missing`: the element does not exist, which fails both polarities. */
  readonly state: 'pass' | 'fail' | 'missing';
  /** What was observed, for the message, for example `text "Pending"`. */
  readonly received: string;
}

interface Spec {
  readonly name: string;
  /** Argument as shown in the message, for example `"Paid"`. */
  readonly arg: string;
  /** What passing means, for example `visible`, `text "Paid"`. */
  readonly expected: string;
  /** Needs exactly one match (strict). */
  readonly single: boolean;
  readonly evaluate: (found: FindElementsResult, node: MatchedNode | undefined) => Verdict;
  readonly hint: string;
}

type TextTest = (value: string) => boolean;

function textTest(expected: string | RegExp, exact: boolean): TextTest {
  if (expected instanceof RegExp) {
    const re = new RegExp(expected.source, expected.flags.replace(/[gy]/g, ''));
    return (value) => re.test(normaliseText(value));
  }
  const wanted = normaliseText(expected);
  if (exact) return (value) => normaliseText(value) === wanted;
  const folded = foldCase(wanted);
  return (value) => foldCase(normaliseText(value)).includes(folded);
}

function showExpected(expected: string | RegExp): string {
  return expected instanceof RegExp ? String(expected) : JSON.stringify(expected);
}

function nodeFacts(node: MatchedNode | undefined): Record<string, unknown> {
  if (node === undefined) return {};
  return {
    node: {
      nodeId: node.id,
      role: node.role,
      name: node.name,
      text: node.password ? null : node.text,
      value: node.password ? null : node.value,
      testId: node.testId,
      visible: node.visible,
      onScreen: node.onScreen,
      enabled: node.enabled,
      password: node.password,
    },
  };
}

const MISSING: Verdict = { state: 'missing', received: 'no element matched' };

function verdict(pass: boolean, received: string): Verdict {
  return { state: pass ? 'pass' : 'fail', received };
}

/** Failure of one poll: the verdict and what it was taken on, or a retryable error. */
interface Failure {
  readonly verdict?: Verdict;
  readonly found?: FindElementsResult;
  readonly error?: PrismError;
}

async function assert(
  session: DriverSession,
  locator: Locator,
  spec: Spec,
  negated: boolean,
  options: ExpectOptions,
): Promise<void> {
  const timeoutMs = checkTimeout(
    options.timeoutMs ?? getAutoWaitDefaults().expectTimeoutMs,
    'timeoutMs',
  );
  const { signal } = options;
  const desc = describeLocator(locator);
  const call = `expect(${desc}).${negated ? 'not.' : ''}${spec.name}(${spec.arg})`;
  let timeouts = 0;

  const attempt = async (): Promise<Attempt<undefined, Failure>> => {
    let found: FindElementsResult;
    try {
      found = await findElements(session, locator, {
        max: 5,
        settle: RESOLVE_SETTLE,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      if (!isPrismError(error)) throw error;
      if (error.code === 'timeout') timeouts++;
      if (signal?.aborted === true || shouldRetry(error, timeouts)) {
        return { ok: false, failure: { error } };
      }
      throw new PrismError({
        code: error.code,
        message: `${call} could not look up the element: ${error.message}`,
        retryable: false,
        ...(error.reason === undefined ? {} : { reason: error.reason }),
        details: { ...error.details, locator, lastError: error.toJSON() },
        cause: error,
      });
    }
    if (spec.single && found.total > 1) {
      const listed = found.matches.map((m) => describeNode(m.node)).join('; ');
      throw new PrismError({
        code: 'ambiguous',
        message:
          `${call}: ${desc} matched ${found.total} elements (${listed}${found.total > found.matches.length ? '; …' : ''}), ` +
          'but this matcher checks one element. Make the locator specific (nth, a filter, within(), by.testId()), ' +
          'or use toHaveCount() to check how many there are.',
        retryable: false,
        details: { locator, total: found.total, matcher: spec.name },
      });
    }
    const v = spec.evaluate(found, found.matches[0]?.node);
    const pass = v.state !== 'missing' && (v.state === 'pass') !== negated;
    return pass ? { ok: true, value: undefined } : { ok: false, failure: { verdict: v, found } };
  };

  const result = await poll(attempt, { timeoutMs, signal, what: call });
  if (result.ok) return;
  const { verdict: last, found, error } = result.failure;
  const node = found?.matches[0]?.node;
  const expected = `${negated ? 'not ' : ''}${spec.expected}`;
  const received =
    last?.received ?? `no answer: the last lookup failed with ${error?.code ?? 'an error'}`;
  const snapshot =
    found === undefined
      ? ''
      : ` Last snapshot${found.snapshotId === undefined ? '' : ` ${found.snapshotId}`}: ` +
        `${found.total} match${found.total === 1 ? '' : 'es'}` +
        `${node === undefined ? '' : `, ${describeNode(node)} (${node.visible ? 'visible' : 'hidden'}, ${node.onScreen ? 'on screen' : 'off-screen'}, ${node.enabled ? 'enabled' : 'disabled'})`}.`;
  const hint =
    last?.state === 'missing'
      ? ' Nothing matched the locator: check it, or make sure the test reaches the screen that shows it.'
      : error !== undefined
        ? ` Last error: ${error.message}`
        : ` ${spec.hint}`;
  throw new PrismError({
    code: 'assertion-failed',
    message:
      `${call} failed after ${formatDuration(timeoutMs)} (${result.attempts} check${result.attempts === 1 ? '' : 's'}). ` +
      `Expected: ${expected}. Received: ${received}.${snapshot}${hint}`,
    retryable: false,
    details: {
      matcher: spec.name,
      negated,
      expected,
      received,
      locator,
      timeoutMs,
      elapsedMs: result.elapsedMs,
      attempts: result.attempts,
      ...(found === undefined
        ? {}
        : {
            total: found.total,
            ...(found.snapshotId === undefined ? {} : { snapshotId: found.snapshotId }),
          }),
      ...nodeFacts(node),
      ...(error === undefined ? {} : { lastError: error.toJSON() }),
    },
  });
}

const visibleSpec: Spec = {
  name: 'toBeVisible',
  arg: '',
  expected: 'visible',
  single: true,
  evaluate: (_found, node) =>
    node === undefined
      ? { state: 'fail', received: 'no element matched' }
      : verdict(node.visible, node.visible ? 'visible' : 'hidden'),
  hint: 'Wait for the screen that shows it, or check that the locator points at the right copy.',
};

function textSpec(
  name: 'toHaveText' | 'toHaveValue',
  expected: string | RegExp,
  exact: boolean,
): Spec {
  const test = textTest(expected, exact);
  const what = name === 'toHaveText' ? 'text' : 'value';
  const mode = expected instanceof RegExp ? 'matching' : exact ? '' : 'containing';
  return {
    name,
    arg: `${showExpected(expected)}${exact || expected instanceof RegExp ? '' : ', { exact: false }'}`,
    expected: `${what} ${mode === '' ? '' : `${mode} `}${showExpected(expected)}`,
    single: true,
    evaluate: (_found, node) => {
      if (node === undefined) return MISSING;
      if (name === 'toHaveValue' && node.password) {
        return { state: 'fail', received: 'a password field, whose value cannot be read' };
      }
      const value = name === 'toHaveText' ? (node.text ?? node.name) : node.value;
      if (value === null) return verdict(false, `no ${what}`);
      return verdict(test(value), `${what} ${JSON.stringify(normaliseText(value))}`);
    },
    hint:
      name === 'toHaveText'
        ? 'Check the expected text, or wait for the state that shows it.'
        : 'Check the expected value, or wait for the input to be filled.',
  };
}

function assertions(session: DriverSession, locator: Locator, negated: boolean): LocatorAssertions {
  const run = (spec: Spec, neg: boolean, options: ExpectOptions | undefined) =>
    assert(session, locator, spec, neg, options ?? {});
  return {
    get not() {
      return assertions(session, locator, !negated);
    },
    toBeVisible: (options) => run(visibleSpec, negated, options),
    toBeHidden: (options) => run(visibleSpec, !negated, options),
    toBeEnabled: (options) =>
      run(
        {
          name: 'toBeEnabled',
          arg: '',
          expected: 'enabled',
          single: true,
          evaluate: (_found, node) =>
            node === undefined
              ? MISSING
              : verdict(node.enabled, node.enabled ? 'enabled' : 'disabled'),
          hint: 'Wait for the form or app state that enables it, or check the test data.',
        },
        negated,
        options,
      ),
    toHaveText: (expected, options) =>
      run(textSpec('toHaveText', expected, options?.exact ?? true), negated, options),
    toHaveValue: (expected, options) =>
      run(textSpec('toHaveValue', expected, options?.exact ?? true), negated, options),
    toHaveCount: (count, options) => {
      if (!Number.isInteger(count) || count < 0) {
        return Promise.reject(
          new PrismError({
            code: 'invalid-request',
            message: `toHaveCount() expects a whole number >= 0, but got ${String(count)}.`,
            retryable: false,
          }),
        );
      }
      return run(
        {
          name: 'toHaveCount',
          arg: String(count),
          expected: `${count} element${count === 1 ? '' : 's'}`,
          single: false,
          evaluate: (found) =>
            verdict(found.total === count, `${found.total} element${found.total === 1 ? '' : 's'}`),
          hint: 'Wait for the list to load, or check the locator.',
        },
        negated,
        options,
      );
    },
  };
}

/**
 * Starts a retrying assertion on a locator (CORE-6, PRD API sketch
 * `await expect(app.find(locator)).toBeVisible()`). Pass a session and a
 * locator, or a {@link BoundLocator} (what `app.find()` will return).
 *
 * Each matcher re-resolves the locator with `findElements` (settle 200 ms /
 * quiet 50 ms) and polls with the auto-wait back-off (0, 50, 100, 250, 500,
 * then every 500 ms) until it passes or `timeoutMs` (default 5 s,
 * `setAutoWaitDefaults({ expectTimeoutMs })`) expires. Lookup errors that
 * auto-wait retries (`stale-*`, `context-not-found`, …) keep it polling;
 * others fail at once.
 *
 * @param target - A driver session, or a bound locator.
 * @param locator - The locator, when `target` is a session.
 * @returns The matchers, with `.not`.
 * @throws PrismError `invalid-request` when a locator is missing.
 *
 * @example
 * ```ts
 * import { by, expect, type DriverSession } from '@prismtest/core';
 *
 * declare const session: DriverSession;
 * await expect(session, by.text('Order placed')).toBeVisible();
 * await expect(session, by.role('progressbar')).toBeHidden({ timeoutMs: 10_000 });
 * await expect({ session, locator: by.testId('total') }).toHaveText('€42.00');
 * await expect(session, by.role('listitem')).not.toHaveCount(0);
 * ```
 */
export function expect(session: DriverSession, locator: Locator): LocatorAssertions;
export function expect(target: BoundLocator): LocatorAssertions;
export function expect(target: DriverSession | BoundLocator, locator?: Locator): LocatorAssertions {
  if ('session' in target && 'locator' in target && locator === undefined) {
    return assertions(target.session, target.locator, false);
  }
  if (locator === undefined) {
    throw new PrismError({
      code: 'invalid-request',
      message:
        'expect() needs a locator: call expect(session, by.text("…")) or expect({ session, locator }).',
      retryable: false,
    });
  }
  return assertions(target as DriverSession, locator, false);
}
