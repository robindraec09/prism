import { afterEach, describe, expect, it } from 'vitest';

import { by } from './locator/by.js';
import { act } from './wait/act.js';
import { fakeSession, n, screen } from './wait/fake-session.test-helper.js';
import {
  MIN_SECRET_LENGTH,
  SecretRegistry,
  clearSecretsForTest,
  globalSecrets,
  maskSecrets,
  registerSecret,
} from './secrets.js';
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
    registerSecret('abcd');
    registerSecret('abcdefg');
    expect(maskSecrets('x abcdefg y abcd')).toBe('x *** y ***');
  });

  it('ignores secrets shorter than MIN_SECRET_LENGTH, which would hide unrelated text', () => {
    expect(MIN_SECRET_LENGTH).toBe(4);
    registerSecret('e');
    registerSecret('End');
    expect(maskSecrets('testEnd failed')).toBe('testEnd failed');
    registerSecret('1234');
    expect(maskSecrets('pin 1234')).toBe('pin ***');
  });

  it('keeps a separate registry per run, and tells listeners about new secrets', () => {
    const run = new SecretRegistry();
    const added: string[] = [];
    run.onAdd((s) => added.push(s));
    expect(run.add('run-only-token')).toBe(true);
    expect(run.add('run-only-token')).toBe(false);
    expect(run.add('abc')).toBe(false);
    expect(added).toEqual(['run-only-token']);
    expect(run.mask('t=run-only-token')).toBe('t=***');
    expect(maskSecrets('t=run-only-token')).toBe('t=run-only-token');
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

describe('the process-wide registry', () => {
  it('lives on globalThis, so every copy of core in a process shares it', () => {
    registerSecret('shared-secret');
    const key = Symbol.for('prismtest.secrets');
    const shared = (globalThis as Record<symbol, unknown>)[key] as SecretRegistry;
    expect(shared).toBe(globalSecrets());
    expect(shared.mask('shared-secret')).toBe('***');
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

  it('registers text typed into a password field even without secret: true', async () => {
    const fake = fakeSession({
      roots: [screen(n('pw', { role: 'textbox', name: 'Password', password: true }))],
    });
    await act(fake.session, by.label('Password'), { kind: 'type', text: 'field-pw-77' });
    expect(fake.actions[0]?.options).toMatchObject({ secret: true });
    expect(maskSecrets('logged in with field-pw-77')).toBe('logged in with ***');
  });

  it('does not register text typed without secret', async () => {
    await act(session, undefined, { kind: 'type', text: 'ada@example.com' });
    expect(maskSecrets('ada@example.com')).toBe('ada@example.com');
  });
});
