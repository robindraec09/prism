import { describe, expect, it } from 'vitest';

import { PrismError } from '../index.js';
import { redactError, redactValue } from './redact.js';

describe('redactValue', () => {
  it('masks inside strings only, leaving numbers, keys and shape alone', () => {
    const value = { count: 10, message: 'pin 10 rejected', list: ['10', 10, null, true] };
    expect(redactValue(value, '10')).toEqual({
      count: 10,
      message: 'pin *** rejected',
      list: ['***', 10, null, true],
    });
  });

  it('never touches keys with a one-character secret', () => {
    expect(redactValue({ name: 'a', label: 'banana' }, 'a')).toEqual({
      name: '***',
      label: 'b***n***n***',
    });
  });

  it('returns the same value when nothing changed, and handles cycles', () => {
    const value: Record<string, unknown> = { a: 'x' };
    value['self'] = value;
    expect(redactValue(value, 'zzz')).toBe(value);
    expect(redactValue('plain', undefined)).toBe('plain');
  });
});

describe('redactError', () => {
  it('rebuilds a PrismError without its cause', () => {
    const error = new PrismError({
      code: 'internal',
      message: 'typed 1234',
      details: { reason: 'x', n: 1234 },
      cause: new Error('1234'),
    });
    const clean = redactError(error, '1234') as PrismError;
    expect(clean.message).toBe('typed ***');
    expect(clean.details).toEqual({ reason: 'x', n: 1234 });
    expect(clean.cause).toBeUndefined();
    expect(clean.retryable).toBe(false);
  });

  it('masks other errors and drops their cause', () => {
    const clean = redactError(new RangeError('bad 1234', { cause: '1234' }), '1234') as Error;
    expect(clean.name).toBe('RangeError');
    expect(clean.message).toBe('bad ***');
    expect(clean.cause).toBeUndefined();
  });

  it('leaves errors alone without a secret', () => {
    const error = new Error('x');
    expect(redactError(error, undefined)).toBe(error);
  });
});
