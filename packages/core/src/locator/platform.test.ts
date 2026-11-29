import { describe, expect, it } from 'vitest';

import { PrismError, by, isResolvedLocator, platformBranchFor, resolvePlatform } from '../index.js';

const signIn = by.platform({
  android: by.testId('sign_in'),
  ios: by.testId('signInButton'),
  default: by.role('button', { name: 'Sign in' }),
});

describe('platformBranchFor', () => {
  it.each([
    ['native', 'android', 'android'],
    ['native', 'ios', 'ios'],
    ['native', 'harmonyos', null],
    ['web:9A3F', 'web', 'web'],
    ['web:9A3F/frame-2', 'android', 'web'],
  ] as const)('%s on %s → %s', (context, platform, branch) => {
    expect(platformBranchFor(context, platform)).toBe(branch);
  });
});

describe('resolvePlatform', () => {
  it('picks the context branch, else default', () => {
    expect(resolvePlatform(signIn, 'android')).toEqual({ kind: 'testId', value: 'sign_in' });
    expect(resolvePlatform(signIn, 'ios')).toEqual({ kind: 'testId', value: 'signInButton' });
    expect(resolvePlatform(signIn, 'web')).toEqual(by.role('button', { name: 'Sign in' }));
    expect(resolvePlatform(signIn, null)).toEqual(by.role('button', { name: 'Sign in' }));
  });

  it('returns non-platform locators unchanged', () => {
    const loc = by.text('OK', { nth: 1 });
    expect(resolvePlatform(loc, 'android')).toBe(loc);
  });

  it('resolves at any depth', () => {
    const resolved = resolvePlatform(
      {
        kind: 'within',
        scope: by.platform({ web: by.css('dialog'), default: by.role('dialog') }),
        target: {
          kind: 'or',
          of: [by.platform({ ios: by.text('OK'), android: by.text('Okay') }), by.testId('ok')],
        },
      },
      'android',
    );
    expect(resolved).toEqual({
      kind: 'within',
      scope: { kind: 'role', role: 'dialog' },
      target: {
        kind: 'or',
        of: [
          { kind: 'text', text: 'Okay' },
          { kind: 'testId', value: 'ok' },
        ],
      },
    });
    expect(isResolvedLocator(resolved)).toBe(true);
  });

  it('resolves nested platform branches', () => {
    const nested = by.platform({
      default: by.platform({ ios: by.text('A'), default: by.text('B') }),
    });
    expect(resolvePlatform(nested, 'ios')).toEqual({ kind: 'text', text: 'A' });
    expect(resolvePlatform(nested, 'web')).toEqual({ kind: 'text', text: 'B' });
  });

  it('keeps the platform node options by wrapping the branch in a one-operand and', () => {
    const loc = by.platform({ default: by.text('Row') }, { nth: -1, filter: { visible: true } });
    expect(resolvePlatform(loc, 'android')).toEqual({
      kind: 'and',
      of: [{ kind: 'text', text: 'Row' }],
      nth: -1,
      filter: { visible: true },
    });
  });

  it('fails with unsupported naming the missing key and what exists', () => {
    const webOnly = by.platform({ web: by.css('a.back') });
    let error: unknown;
    try {
      resolvePlatform(webOnly, 'ios');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(PrismError);
    const err = error as PrismError;
    expect(err.code).toBe('unsupported');
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/no "ios" branch and no "default" branch \(it has: web\)/);
    expect(err.message).toMatch(/Add the "ios" or "default" branch/);
    expect(err.details).toMatchObject({ missing: 'ios', present: ['web'] });
  });

  it('names "default" when the platform is unknown', () => {
    expect(() => resolvePlatform(by.platform({ android: by.text('x') }), null)).toThrow(
      /no "default" branch \(it has: android\).*Add the "default" branch/,
    );
  });
});
