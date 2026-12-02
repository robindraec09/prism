import { describe, expect, it } from 'vitest';

import {
  FINAL_NOT_INTERACTABLE_REASONS,
  HOST_ERROR_CODES,
  KNOWN_ERROR_CODES,
  NOT_INTERACTABLE_REASONS,
  PrismAssertionError,
  PrismError,
  STATELESS_COMMANDS,
  defaultRetryable,
  isKnownErrorCode,
  isPrismError,
  type KnownErrorCode,
  type WireError,
} from '../index.js';

const message =
  'No node matched role=button name~"Log in" in the native context (6 nodes searched). Check the label, or use by.testId().';

describe('defaultRetryable', () => {
  // protocol.md §6.3, "Retryable" column, for errors the host raises itself.
  const retryable: readonly KnownErrorCode[] = [
    'busy',
    'element-not-found',
    'stale-node',
    'stale-snapshot',
    'not-interactable',
    'context-not-found',
    'agent-crashed',
  ];

  it.each([...KNOWN_ERROR_CODES])('follows protocol.md §6.3 for %s', (code) => {
    expect(defaultRetryable(code)).toBe(retryable.includes(code));
  });

  it('treats keyboard-unavailable as final', () => {
    expect(defaultRetryable('not-interactable', { reason: 'keyboard-unavailable' })).toBe(false);
    expect(defaultRetryable('not-interactable', { reason: 'obscured' })).toBe(true);
  });

  it('treats outside-within as final (a host conversion error, protocol.md §7.1)', () => {
    expect(defaultRetryable('not-interactable', { reason: 'outside-within' })).toBe(false);
  });

  it('treats not-editable as final: waiting does not make a checkbox a text field', () => {
    expect(defaultRetryable('not-interactable', { reason: 'not-editable' })).toBe(false);
    const err = new PrismError({
      code: 'not-interactable',
      message:
        'The target (input[type=checkbox]) is not a text field. Target an input or textarea.',
      details: { reason: 'not-editable' },
    });
    expect(err.reason).toBe('not-editable');
    expect(err.retryable).toBe(false);
  });

  it('treats navigation-failed as final: auto-wait does not repeat navigations', () => {
    expect(defaultRetryable('navigation-failed')).toBe(false);
    const err = new PrismError({
      code: 'navigation-failed',
      message:
        'Could not load http://localhost:3000/: net::ERR_CONNECTION_REFUSED. Check that the server is running.',
      details: { url: 'http://localhost:3000/', errorText: 'net::ERR_CONNECTION_REFUSED' },
    });
    expect(err.retryable).toBe(false);
    expect(isKnownErrorCode(err.code)).toBe(true);
  });

  it('retries every reason except the final ones', () => {
    // protocol-sync.test.ts checks FINAL_NOT_INTERACTABLE_REASONS against protocol.md §6.3.
    for (const reason of NOT_INTERACTABLE_REASONS) {
      expect(defaultRetryable('not-interactable', { reason })).toBe(
        !(FINAL_NOT_INTERACTABLE_REASONS as readonly string[]).includes(reason),
      );
    }
  });

  it('retries typing while nothing has focus yet (element-not-found, details.focused: null)', () => {
    const err = new PrismError({
      code: 'element-not-found',
      message:
        'Typing needs a focused text field, but nothing has focus yet. Waiting for focus; tap the field or pass it as the target.',
      details: { focused: null },
    });
    expect(err.retryable).toBe(true);
    expect(err.reason).toBeUndefined();
  });

  it.each([...STATELESS_COMMANDS])('retries a timeout of the stateless command %s', (cmd) => {
    expect(defaultRetryable('timeout', { cmd })).toBe(true);
  });

  it.each(['action.tap', 'action.type', 'app.launch', 'alert.accept', 'session.start'])(
    'does not retry a timeout of %s, whose effect may already have happened',
    (cmd) => {
      expect(defaultRetryable('timeout', { cmd })).toBe(false);
    },
  );

  it('does not retry unknown codes, or timeouts of an unknown command', () => {
    expect(defaultRetryable('quota-exceeded')).toBe(false);
    expect(defaultRetryable('timeout')).toBe(false);
  });

  it('lists exactly the stateless commands of protocol.md §6.3', () => {
    expect([...STATELESS_COMMANDS].sort()).toEqual(
      [
        'tree.get',
        'element.find',
        'element.hitTest',
        'screen.screenshot',
        'device.info',
        'alert.get',
        'keyboard.state',
        'idle.wait',
      ].sort(),
    );
  });
});

describe('isKnownErrorCode', () => {
  it('accepts protocol codes and rejects others', () => {
    expect(isKnownErrorCode('ambiguous')).toBe(true);
    expect(isKnownErrorCode('quota-exceeded')).toBe(false);
  });
});

describe('PrismError', () => {
  it('carries code, message and default retryable', () => {
    const err = new PrismError({ code: 'element-not-found', message });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('PrismError');
    expect(err.message).toBe(message);
    expect(err.code).toBe('element-not-found');
    expect(err.retryable).toBe(true);
    expect(err.reason).toBeUndefined();
    expect(err.details).toEqual({});
  });

  it('uses cmd for the default retryable of a timeout', () => {
    expect(new PrismError({ code: 'timeout', message, cmd: 'tree.get' }).retryable).toBe(true);
    expect(new PrismError({ code: 'timeout', message, cmd: 'action.tap' }).retryable).toBe(false);
  });

  it('lets an explicit retryable override the default', () => {
    expect(new PrismError({ code: 'timeout', message, retryable: true }).retryable).toBe(true);
    expect(new PrismError({ code: 'busy', message, retryable: false }).retryable).toBe(false);
  });

  it('takes the reason from options, else from details', () => {
    const explicit = new PrismError({ code: 'not-interactable', message, reason: 'disabled' });
    expect(explicit.reason).toBe('disabled');

    const fromDetails = new PrismError({
      code: 'not-interactable',
      message,
      details: { reason: 'keyboard-unavailable' },
    });
    expect(fromDetails.reason).toBe('keyboard-unavailable');
    expect(fromDetails.retryable).toBe(false);

    const nonString = new PrismError({ code: 'internal', message, details: { reason: 42 } });
    expect(nonString.reason).toBeUndefined();
  });

  it('keeps the cause', () => {
    const cause = new Error('ECONNREFUSED');
    expect(new PrismError({ code: 'agent-crashed', message, cause }).cause).toBe(cause);
    expect('cause' in new PrismError({ code: 'agent-crashed', message })).toBe(false);
  });

  it('converts from a wire error, keeping the agent’s retryable flag', () => {
    const err = PrismError.fromWire({
      code: 'timeout',
      message: 'tree.get took longer than 10000 ms. The app may be busy; retrying once.',
      retryable: true,
    });
    expect(err.code).toBe('timeout');
    expect(err.retryable).toBe(true);
    expect(err.details).toEqual({});

    const withReason = PrismError.fromWire({
      code: 'not-interactable',
      message: 'Button "Sign in" is covered by the keyboard. Hide the keyboard first.',
      retryable: true,
      details: { reason: 'keyboard-covering', locator: { kind: 'text', text: 'Sign in' } },
    });
    expect(withReason.reason).toBe('keyboard-covering');
    expect(withReason.details['locator']).toEqual({ kind: 'text', text: 'Sign in' });
  });

  it('writes a constructor reason into details on serialise', () => {
    const err = new PrismError({
      code: 'not-interactable',
      reason: 'disabled',
      message,
      details: { locator: { kind: 'text', text: 'Pay' } },
    });
    expect(err.toJSON().details).toEqual({
      locator: { kind: 'text', text: 'Pay' },
      reason: 'disabled',
    });
    expect(err.details).toEqual({ locator: { kind: 'text', text: 'Pay' } });
  });

  it('round-trips through toJSON and fromWire', () => {
    const original = new PrismError({
      code: 'not-interactable',
      reason: 'keyboard-unavailable',
      message,
      details: { found: 1 },
    });
    const copy = PrismError.fromWire(JSON.parse(JSON.stringify(original)) as WireError);
    expect(copy.code).toBe(original.code);
    expect(copy.message).toBe(original.message);
    expect(copy.retryable).toBe(false);
    expect(copy.reason).toBe('keyboard-unavailable');
    expect(copy.toJSON()).toEqual(original.toJSON());
  });

  it('accepts codes from newer protocol versions', () => {
    const err = PrismError.fromWire({ code: 'quota-exceeded', message, retryable: true });
    expect(err.code).toBe('quota-exceeded');
    expect(err.retryable).toBe(true);
  });

  it('serialises to its wire shape', () => {
    const err = new PrismError({
      code: 'ambiguous',
      message,
      details: { found: 2 },
    });
    expect(JSON.parse(JSON.stringify(err))).toEqual({
      code: 'ambiguous',
      message,
      retryable: false,
      details: { found: 2 },
    });
  });
});

describe('isPrismError', () => {
  const err = new PrismError({ code: 'stale-node', message });

  it('recognises PrismErrors, optionally by code', () => {
    expect(isPrismError(err)).toBe(true);
    expect(isPrismError(err, 'stale-node')).toBe(true);
    expect(isPrismError(err, 'stale-snapshot')).toBe(false);
  });

  it('recognises a PrismError from another copy of the package', () => {
    const foreign = Object.assign(new Error(message), {
      name: 'PrismError',
      code: 'busy',
      retryable: true,
    });
    expect(isPrismError(foreign)).toBe(true);
    expect(isPrismError(foreign, 'busy')).toBe(true);
  });

  it.each<[string, unknown]>([
    ['a plain Error', new Error(message)],
    ['a look-alike without code', Object.assign(new Error(message), { name: 'PrismError' })],
    ['a plain object', { name: 'PrismError', code: 'busy', retryable: true }],
    ['undefined', undefined],
  ])('rejects %s', (_name, value) => {
    expect(isPrismError(value)).toBe(false);
  });
});

describe('host-only error codes', () => {
  it('are not protocol codes', () => {
    for (const code of Object.values(HOST_ERROR_CODES)) {
      expect(isKnownErrorCode(code)).toBe(false);
    }
  });

  it('PrismAssertionError is a non-retryable assertion-failed PrismError with expected and actual', () => {
    const err = new PrismAssertionError({
      message: 'Expected 3 elements, found 2.',
      matcher: 'toHaveCount',
      negated: true,
      expected: 3,
      actual: 2,
      details: { total: 2 },
    });
    expect(err).toBeInstanceOf(PrismError);
    expect(isPrismError(err, HOST_ERROR_CODES.ASSERTION_FAILED)).toBe(true);
    expect(err.retryable).toBe(false);
    expect([err.matcher, err.negated, err.expected, err.actual]).toEqual([
      'toHaveCount',
      true,
      3,
      2,
    ]);
    expect(err.toJSON().details).toEqual({ matcher: 'toHaveCount', negated: true, total: 2 });
  });
});
