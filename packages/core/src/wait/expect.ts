import type { DriverSession } from '../driver/driver.js';
import { PrismAssertionError, PrismError, isPrismError } from '../driver/errors.js';
import type { Locator } from '../driver/locator.js';
import type { MatchedNode } from '../driver/tree.js';
import { formatDuration } from '../format-duration.js';
import { findElements, type FindElementsResult } from '../locator/find.js';
import { describeLocator } from '../locator/match.js';
import { foldCase, normaliseText } from '../locator/text.js';
import type { AutoWaitOptions } from './act.js';
import { checkTimeout, getAutoWaitDefaults } from './config.js';
import { describeNode } from './nearest.js';
import {
  HOST_GRACE_MS,
  RESOLVE_SETTLE,
  callBudget,
  guard,
  poll,
  shouldRetry,
  type Attempt,
} from './retry.js';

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
 * passes or its timeout expires, re-resolving the locator each time.
 * `toBeVisible`, `toBeEnabled`, `toHaveText` and `toHaveValue` are strict:
 * more than one match fails at once with `ambiguous`. The hidden check
 * (`toBeHidden`, `not.toBeVisible`) is not: it passes when no match is
 * visible. `toBeEnabled`, `toHaveText` and `toHaveValue` need the element
 * to exist, also under `not`, and a state that cannot be read (a password
 * field's text or value) fails with and without `not`.
 *
 * Failures reject with a {@link PrismAssertionError}: code
 * `assertion-failed` (`HOST_ERROR_CODES.ASSERTION_FAILED`, host only, never
 * on the wire), `expected` and `actual` for diffs, and `details` with the
 * readable `expected`/`received` and the last snapshot's facts.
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
   * No match is `visible`: nothing matches, or every match is hidden (not
   * strict). Same as `not.toBeVisible()`.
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
   * Exactly one element matches and its text matches: `text`, else the
   * accessible `name`, except for `textbox` and `searchbox`, whose name is a
   * label. A password field's text cannot be read and always fails.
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
   * value cannot be read: the matcher fails, and so does `not.toHaveValue`.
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

/**
 * One evaluation of a matcher on a fresh find result. `missing` (the element
 * does not exist) and `unknown` (its state cannot be read, for example a
 * password field's value) fail both the matcher and its `.not`.
 */
interface Verdict {
  readonly state: 'pass' | 'fail' | 'missing' | 'unknown';
  /** What was observed, for the message, for example `text "Pending"`. */
  readonly received: string;
  /** The observed value, for reporters' diffs (`PrismAssertionError.actual`). */
  readonly actual: unknown;
}

interface Spec {
  readonly name: string;
  /** Argument as shown in the message, for example `"Paid"`. */
  readonly arg: string;
  /** What passing means, for example `visible`, `text "Paid"`. */
  readonly expected: string;
  /** The wanted value, for reporters' diffs (`PrismAssertionError.expected`). */
  readonly expectedValue: unknown;
  /** Whether more than one match fails at once with `ambiguous`, given the polarity. */
  readonly strict: (negated: boolean) => boolean;
  /** How many matches to fetch; the hidden check looks at all of them. */
  readonly max?: number;
  readonly evaluate: (found: FindElementsResult, negated: boolean) => Verdict;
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

const MISSING: Verdict = { state: 'missing', received: 'no element matched', actual: undefined };

function verdict(pass: boolean, received: string, actual: unknown): Verdict {
  return { state: pass ? 'pass' : 'fail', received, actual };
}

function passes(v: Verdict, negated: boolean): boolean {
  if (v.state === 'missing' || v.state === 'unknown') return false;
  return (v.state === 'pass') !== negated;
}

/** Failure of one poll: the verdict and what it was taken on, or a retryable error. */
interface Failure {
  readonly verdict?: Verdict;
  readonly found?: FindElementsResult;
  readonly error?: PrismError;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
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
  const strict = spec.strict(negated);
  let timeouts = 0;

  const attempt = async (_n: number, remaining: number): Promise<Attempt<undefined, Failure>> => {
    let found: FindElementsResult;
    try {
      const budget = callBudget(remaining);
      found = await guard(
        findElements(session, locator, {
          max: spec.max ?? 5,
          settle: RESOLVE_SETTLE,
          timeoutMs: budget,
          ...(signal === undefined ? {} : { signal }),
        }),
        'findElements()',
        budget + HOST_GRACE_MS,
        signal,
      );
    } catch (error) {
      // poll() turns an abort into `cancelled`.
      if (signal?.aborted === true || !isPrismError(error)) throw error;
      if (error.code === 'timeout') timeouts++;
      if (shouldRetry(error, timeouts)) return { ok: false, failure: { error } };
      throw new PrismError({
        code: error.code,
        message: `${call} could not look up the element: ${error.message}`,
        retryable: false,
        ...(error.reason === undefined ? {} : { reason: error.reason }),
        details: { ...error.details, locator, lastError: error.toJSON() },
        cause: error,
      });
    }
    if (strict && found.total > 1) {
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
    const v = spec.evaluate(found, negated);
    return passes(v, negated)
      ? { ok: true, value: undefined }
      : { ok: false, failure: { verdict: v, found } };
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
      : last?.state === 'unknown'
        ? ' This state cannot be read, so the matcher fails with and without .not.'
        : error !== undefined
          ? ` Last error: ${error.message}`
          : ` ${spec.hint}`;
  throw new PrismAssertionError({
    message:
      `${call} failed after ${formatDuration(result.elapsedMs)} ` +
      `(timeout ${formatDuration(timeoutMs)}, ${plural(result.attempts, 'check')}). ` +
      `Expected: ${expected}. Received: ${received}.${snapshot}${hint}`,
    matcher: spec.name,
    negated,
    expected: spec.expectedValue,
    actual: last?.actual,
    details: {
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

/** Matches fetched for the hidden check, which passes only when none of them is visible. */
const HIDDEN_MAX = 100;

const visibleSpec: Spec = {
  name: 'toBeVisible',
  arg: '',
  expected: 'visible',
  expectedValue: true,
  // toBeVisible is strict; toBeHidden / not.toBeVisible pass when no match is visible.
  strict: (negated) => !negated,
  max: HIDDEN_MAX,
  evaluate: (found, negated) => {
    if (!negated) {
      const node = found.matches[0]?.node;
      return node === undefined
        ? verdict(false, 'no element matched', false)
        : verdict(node.visible, node.visible ? 'visible' : 'hidden', node.visible);
    }
    const visible = found.matches.filter((m) => m.node.visible).length;
    if (visible === 0 && found.total > found.matches.length) {
      return {
        state: 'unknown',
        received: `${found.total} matches, more than the ${found.matches.length} that could be checked`,
        actual: undefined,
      };
    }
    if (found.total === 0) return verdict(false, 'no element matched', false);
    const shown =
      found.total === 1
        ? visible > 0
          ? 'visible'
          : 'hidden'
        : `${visible} of ${found.total} matches visible`;
    return verdict(visible > 0, shown, visible > 0);
  },
  hint: 'Wait for the screen that shows it, or check that the locator points at the right copy.',
};

/** Roles whose accessible name is a label, not their text: no `name` fallback for `toHaveText`. */
const NO_NAME_FALLBACK: ReadonlySet<string> = new Set(['textbox', 'searchbox']);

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
    expectedValue: expected instanceof RegExp ? String(expected) : expected,
    strict: () => true,
    evaluate: (found) => {
      const node = found.matches[0]?.node;
      if (node === undefined) return MISSING;
      if (node.password) {
        return {
          state: 'unknown',
          received: `a password field, whose ${what} cannot be read`,
          actual: undefined,
        };
      }
      const value =
        name === 'toHaveValue'
          ? node.value
          : (node.text ?? (NO_NAME_FALLBACK.has(node.role) ? null : node.name));
      if (value === null) return verdict(false, `no ${what}`, null);
      const shown = normaliseText(value);
      return verdict(test(value), `${what} ${JSON.stringify(shown)}`, shown);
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
          expectedValue: true,
          strict: () => true,
          evaluate: (found) => {
            const node = found.matches[0]?.node;
            return node === undefined
              ? MISSING
              : verdict(node.enabled, node.enabled ? 'enabled' : 'disabled', node.enabled);
          },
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
          expected: plural(count, 'element'),
          expectedValue: count,
          strict: () => false,
          evaluate: (found) =>
            verdict(found.total === count, plural(found.total, 'element'), found.total),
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
 * others fail at once. An aborted `signal` rejects with `cancelled` at once.
 *
 * The name clashes with a test framework's own `expect` (Vitest, Jest) in
 * the same file. Import it under another name there:
 * `import { expect as prismExpect } from '@prismtest/core'`. The Prism
 * runner (P0-07) will provide one `expect` for both.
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
 *
 * @example
 * ```ts
 * // Next to Vitest's expect:
 * import { expect } from 'vitest';
 * import { by, expect as prismExpect } from '@prismtest/core';
 *
 * await prismExpect(session, by.text('Saved')).toBeVisible();
 * expect(1 + 1).toBe(2);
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
