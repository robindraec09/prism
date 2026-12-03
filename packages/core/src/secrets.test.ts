import { afterEach, describe, expect, it } from 'vitest';

import { act } from './wait/act.js';
import { clearSecretsForTest, maskSecrets, registerSecret } from './secrets.js';
import type { DriverSession } from './driver/driver.js';

afterEach(() => {
  clearSecretsForTest();
});

describe('maskSecrets', () => {
  it('returns values unchanged when no secret is registered', () => {
    const value = { a: 'hunter2' };
    expect(maskSecrets(value)).toBe(value);
  });

  it('masks every registered secret in strings of nested objects and arrays, not in keys', () => {
    registerSecret('hunter2');
    registerSecret('tok-123');
    expect(
      maskSecrets({ hunter2: ['pw hunter2', { t: 'Bearer tok-123' }], n: 1, ok: true, none: null }),
    ).toEqual({ hunter2: ['pw ***', { t: 'Bearer ***' }], n: 1, ok: true, none: null });
  });

  it('masks the longer of two overlapping secrets whole', () => {
    registerSecret('abc');
    registerSecret('abcdef');
    expect(maskSecrets('x abcdef y abc')).toBe('x *** y ***');
  });

  it('ignores empty secrets and leaves class instances alone', () => {
    registerSecret('');
    expect(maskSecrets('anything')).toBe('anything');
    registerSecret('s3cret');
    const error = new Error('s3cret');
    expect(maskSecrets(error)).toBe(error);
  });

  it('copes with cycles', () => {
    registerSecret('s3cret');
    const value: Record<string, unknown> = { a: 's3cret' };
    value['self'] = value;
    const out = maskSecrets(value);
    expect(out['a']).toBe('***');
  });
});

describe('act registers typed secrets', () => {
  const session = {
    capabilities: new Set<string>(),
    type: async () => ({ at: { x: 0, y: 0 } }),
  } as unknown as DriverSession;

  it('registers the text of a type action with secret: true', async () => {
    await act(session, undefined, { kind: 'type', text: 'pin-8642', secret: true });
    expect(maskSecrets('typed pin-8642')).toBe('typed ***');
  });

  it('does not register text typed without secret', async () => {
    await act(session, undefined, { kind: 'type', text: 'ada@example.com' });
    expect(maskSecrets('ada@example.com')).toBe('ada@example.com');
  });
});
