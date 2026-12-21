import { afterEach, describe, expect, it } from 'vitest';

import { doublingRatio } from './growth.test-helper.js';
import { by } from './locator/by.js';
import { act } from './wait/act.js';
import { fakeSession, n, screen } from './wait/fake-session.test-helper.js';
import {
  MIN_SECRET_LENGTH,
  SecretRegistry,
  clearSecretsForTest,
  globalSecrets,
  maskSecrets,
  registerCookiePair,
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
    expect(out['self']).toBe(out);
  });

  it('masks an object met twice both times, never returning the original', () => {
    registerSecret('s3cret');
    const shared = { token: 's3cret' };
    const out = maskSecrets({ first: shared, all: [shared], again: shared });
    expect(out).toEqual({
      first: { token: '***' },
      all: [{ token: '***' }],
      again: { token: '***' },
    });
    expect(out.all[0]).toBe(out.first);
    const list = maskSecrets([shared, shared]);
    expect(list[1]).toBe(list[0]);
    expect(list[1]).toEqual({ token: '***' });
    // Unchanged objects stay themselves, also when met twice.
    const clean = { a: 'x' };
    const both = { one: clean, two: clean };
    expect(maskSecrets(both)).toBe(both);
  });

  it('masks a secret inside a cycle reached twice', () => {
    registerSecret('s3cret');
    const a: Record<string, unknown> = { token: 's3cret' };
    const b: Record<string, unknown> = { a };
    a['b'] = b;
    const out = maskSecrets([a, b]);
    const outA = out[0] as Record<string, unknown>;
    const outB = out[1] as Record<string, unknown>;
    expect(outA['token']).toBe('***');
    expect(outA['b']).toBe(outB);
    expect(outB['a']).toBe(outA);
  });
});

describe('cookie pairs (P0-25e)', () => {
  it('masks a cookie value of any length after its name, never the bare word', () => {
    registerCookiePair('sid', '7');
    registerCookiePair('consent', 'true');
    registerCookiePair('tk', 'a1b');
    expect(
      maskSecrets({
        header: 'cookie: sid=7; consent=true; tk=a1b',
        message: 'expected true to be false (7 tries, token a1b)',
      }),
    ).toEqual({
      header: 'cookie: sid=***; consent=***; tk=***',
      message: 'expected true to be false (7 tries, token a1b)',
    });
    expect(maskSecrets('sid=70 xsid=7 consent=truer')).toBe('sid=70 xsid=7 consent=truer');
  });

  it('applies after secrets, and ignores invalid names, empty values and known pairs', () => {
    const run = new SecretRegistry();
    const added: string[] = [];
    run.onAddCookie((name, value) => added.push(`${name}=${value}`));
    expect(run.addCookie('sid', '7')).toBe(true);
    expect(run.addCookie('sid', '7')).toBe(false);
    expect(run.addCookie('bad name', 'x')).toBe(false);
    // A token character, but util.inspect quotes strings with it, so it is never a pair name.
    expect(run.addCookie("it's", 'x')).toBe(false);
    expect(run.addCookie('', 'x')).toBe(false);
    expect(run.addCookie('empty', '')).toBe(false);
    expect(run.addCookie('masked', '***')).toBe(false);
    expect(added).toEqual(['sid=7']);
    run.add('long-session-value');
    expect(run.mask('sid=7 id=long-session-value')).toBe('sid=*** id=***');
    // The other registry is untouched.
    expect(maskSecrets('sid=7')).toBe('sid=7');
  });

  it('counts a pair with the characters around it in maxLength, for split output', () => {
    const run = new SecretRegistry();
    expect(run.maxLength).toBe(0);
    run.addCookie('consent', 'true');
    expect(run.maxLength).toBe('consent=true'.length + 2);
    run.add('a-much-longer-secret-value');
    expect(run.maxLength).toBe('a-much-longer-secret-value'.length);
  });

  it('keeps at most 10,000 pairs', () => {
    const run = new SecretRegistry();
    for (let i = 0; i < 10_000; i++) expect(run.addCookie('v', String(i))).toBe(true);
    expect(run.addCookie('v', 'one-too-many')).toBe(false);
    expect(run.mask('v=9999 v=one-too-many')).toBe('v=*** v=one-too-many');
  });

  it('adds 10,000 values of one name in bounded time (every virtual user of a load test)', () => {
    // Before the fix each add re-sorted the name's values: about 2 s for 10,000. Now about
    // 1 ms; checked by how it grows (P0-34), since a tight fixed bound failed on stalled runners.
    const addValues = (n: number): SecretRegistry => {
      const registry = new SecretRegistry();
      for (let i = 0; i < n; i++) registry.addCookie('sid', `v${i}`);
      return registry;
    };
    const start = performance.now();
    const run = addValues(10_000);
    // Generous: half the old 2 s, so the quadratic code fails here at once.
    expect(performance.now() - start).toBeLessThan(1_000);
    // Linear: doubling the values about doubles the time (quadratic: about 4x). 5,000 to
    // 10,000, the registry's cap.
    expect(doublingRatio(addValues, 5_000)).toBeLessThan(3);
    expect(run.addCookie('sid', 'past-the-cap')).toBe(false);
    expect(run.mask('sid=v1234; sid=v42;')).toBe('sid=***; sid=***;');
    expect(run.maxLength).toBe('sid=v9999'.length + 2);
  });

  it('masks a pair ending a sentence in an error message and stack', () => {
    registerCookiePair('sid', '7');
    const error = new Error('Expected cookie sid=7.');
    const out = maskSecrets({ message: error.message, stack: error.stack ?? '' });
    expect(out.message).toBe('Expected cookie sid=***.');
    expect(out.stack).toContain('Error: Expected cookie sid=***.\n');
    expect(out.stack).not.toContain('sid=7');
  });

  it('is forgotten by clear()', () => {
    const run = new SecretRegistry();
    run.addCookie('sid', '7');
    run.clear();
    expect(run.mask('sid=7')).toBe('sid=7');
    expect(run.maxLength).toBe(0);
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
