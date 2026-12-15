import assert, { AssertionError } from 'node:assert';

import { afterEach, describe, expect, it } from 'vitest';

import { PrismAssertionError, PrismError } from '../driver/errors.js';
import { clearSecretsForTest, registerSecret } from '../secrets.js';
import { formatTestError, serializeError } from './serialize.js';

afterEach(() => {
  clearSecretsForTest();
});

describe('serializeError', () => {
  it('keeps PrismAssertionError matcher, expected and actual as inspected text', () => {
    const s = serializeError(
      new PrismAssertionError({
        message: 'expect(testId="total").toHaveText("Paid") failed after 5.0s.',
        matcher: 'toHaveText',
        negated: false,
        expected: 'Paid',
        actual: 'Pending',
        details: { locator: { kind: 'testId', id: 'total' } },
      }),
    );
    expect(s).toMatchObject({
      name: 'PrismAssertionError',
      code: 'assertion-failed',
      retryable: false,
      isAssertion: true,
      matcher: 'toHaveText',
      negated: false,
      expected: "'Paid'",
      actual: "'Pending'",
      details: { matcher: 'toHaveText', locator: { kind: 'testId', id: 'total' } },
    });
  });

  it("treats Node's AssertionError as an assertion with its operator as matcher", () => {
    const s = serializeError(
      new AssertionError({ actual: { a: 1 }, expected: { a: 2 }, operator: 'deepStrictEqual' }),
    );
    expect(s).toMatchObject({
      name: 'AssertionError',
      isAssertion: true,
      matcher: 'deepStrictEqual',
      expected: '{ a: 2 }',
      actual: '{ a: 1 }',
    });
  });

  it('keeps PrismError code, retryable and JSON-safe details, and appends the cause', () => {
    const details: Record<string, unknown> = { big: 10n, fn: () => undefined };
    details['self'] = details;
    const s = serializeError(
      new PrismError({
        code: 'element-not-found',
        message: 'No element matches text "Pay".',
        details,
        cause: new TypeError('socket closed'),
      }),
    );
    expect(s.code).toBe('element-not-found');
    expect(s.retryable).toBe(true);
    expect(s.details).toEqual({ big: '10n', fn: '[Function fn]', self: '[Circular]' });
    expect(s.stack).toContain('Caused by: TypeError: socket closed');
    expect(s.isAssertion).toBeUndefined();
  });

  it('explains a thrown value that is not an Error', () => {
    expect(serializeError('oops').message).toBe(
      "A value that is not an Error was thrown: 'oops'. Throw an Error so the report can show a stack.",
    );
  });

  it('drops stack frames of the runner itself', () => {
    const error = new Error('x');
    error.stack = [
      'Error: x',
      '    at userCode (file:///repo/tests/a.test.ts:3:9)',
      `    at runAttempt (${new URL('./execute.ts', import.meta.url).href}:10:2)`,
    ].join('\n');
    expect(serializeError(error).stack).toBe(
      'Error: x\n    at userCode (file:///repo/tests/a.test.ts:3:9)',
    );
  });

  it('masks only free text, never the name, code or flags', () => {
    registerSecret('assertion');
    registerSecret('PrismAssertionError');
    const s = serializeError(
      new PrismAssertionError({
        message: 'assertion text',
        matcher: 'toHaveText',
        negated: false,
        expected: 'a',
        actual: 'b',
      }),
    );
    expect(s.name).toBe('PrismAssertionError');
    expect(s.code).toBe('assertion-failed');
    expect(s.matcher).toBe('toHaveText');
    expect(s.message).toBe('*** text');
  });

  it('masks registered secrets everywhere, including expected and actual', () => {
    registerSecret('hunter2');
    const s = serializeError(
      new PrismAssertionError({
        message: 'Expected hunter2',
        matcher: 'toHaveValue',
        negated: false,
        expected: 'hunter2',
        actual: 'x hunter2',
        details: { typed: 'hunter2' },
      }),
    );
    expect(JSON.stringify(s)).not.toContain('hunter2');
    expect(s.expected).toBe("'***'");
  });
});

describe('serializeError masks cookie values whatever their length (P0-25e)', () => {
  const cookies = [
    { name: 'sid', value: '7', domain: 'localhost', path: '/', httpOnly: true },
    { name: 'consent', value: 'true', domain: 'localhost', path: '/' },
    { name: 'tk', value: 'a1b', domain: 'localhost', path: '/' },
  ];

  function thrown(fn: () => void): unknown {
    try {
      fn();
    } catch (error) {
      return error;
    }
    throw new Error('did not throw');
  }

  it('in a deepStrictEqual of cookie lists: expected, actual and the diff in the message', () => {
    const error = thrown(() =>
      assert.deepStrictEqual(cookies, [{ ...cookies[0], value: '8' }, cookies[1], cookies[2]]),
    );
    // Node quotes the values in its diff.
    expect((error as Error).message).toContain("value: '7'");
    const s = serializeError(error);
    const all = [s.message, s.stack ?? '', s.expected ?? '', s.actual ?? ''].join('\n');
    for (const quoted of ["'7'", "'8'", "'true'", "'a1b'"]) expect(all).not.toContain(quoted);
    expect(s.actual).toContain("name: 'consent', value: '***'");
    expect(s.expected).toContain("name: 'sid', value: '***'");
    expect(s.message).toContain("value: '***'");
  });

  it('in Cookie and Set-Cookie headers, keeping the unrelated word "true" in the message', () => {
    const error = new AssertionError({
      message: 'expected cached to be true for sid=7',
      actual: { 'set-cookie': ['sid=7; Path=/', 'consent=true; Max-Age=60'], cached: 'true' },
      expected: { cookie: 'tk=a1b', cached: 'false' },
      operator: 'deepStrictEqual',
    });
    const s = serializeError(error);
    expect(s.message).toMatch(/^expected cached to be true for sid=\*\*\*/);
    // Node appends a diff of actual and expected; the unrelated 'true' there stays too.
    expect(s.message).not.toMatch(/sid=7|tk=a1b|consent=true/);
    if (s.message.includes('cached:')) expect(s.message).toContain("cached: 'true'");
    expect(s.actual).toBe(
      "{ 'set-cookie': [ 'sid=***; Path=/', 'consent=***; Max-Age=60' ], cached: 'true' }",
    );
    expect(s.expected).toBe("{ cookie: 'tk=***', cached: 'false' }");
  });

  it('in the details of any error, without touching an error that holds no cookie', () => {
    const s = serializeError(
      new PrismError({
        code: 'invalid-request',
        message: 'Could not set sid (true is not allowed)',
        retryable: false,
        details: { cookies, request: { headers: { Cookie: 'sid=7' } } },
      }),
    );
    expect(JSON.stringify(s.details)).not.toMatch(/"7"|"true"|"a1b"|sid=7/);
    expect(s.details?.['request']).toEqual({ headers: { Cookie: 'sid=***' } });
    // The message names the cookie but has no value of it: the word "true" stays.
    expect(s.message).toBe('Could not set sid (true is not allowed)');
    const plain = serializeError(new Error("got 'true' for sid=7"));
    expect(plain.message).toBe("got 'true' for sid=7");
  });

  it('still masks long values anywhere through the registry', () => {
    registerSecret('long-session-identifier');
    const s = serializeError(new Error('saw long-session-identifier'));
    expect(s.message).toBe('saw ***');
  });
});

describe('formatTestError', () => {
  it('renders message, Expected/Received and the frames without repeating the message', () => {
    const text = formatTestError({
      name: 'PrismAssertionError',
      message: 'toHaveCount failed.',
      negated: true,
      expected: '3',
      actual: '3',
      stack: 'PrismAssertionError: toHaveCount failed.\n    at t (file:///a.test.ts:1:1)',
    });
    expect(text).toBe(
      [
        'PrismAssertionError: toHaveCount failed.',
        '',
        'Expected: not 3',
        'Received: 3',
        '',
        '    at t (file:///a.test.ts:1:1)',
      ].join('\n'),
    );
  });

  it('renders a plain error as its name and message', () => {
    expect(formatTestError({ name: 'TypeError', message: 'x is undefined' })).toBe(
      'TypeError: x is undefined',
    );
  });
});
