import { describe, expect, it } from 'vitest';

import { PrismError, by, isResolvedLocator, type KnownRole, type Locator } from '../index.js';

function thrown(fn: () => unknown): PrismError {
  try {
    fn();
  } catch (error) {
    if (error instanceof PrismError) return error;
    throw error;
  }
  throw new Error('expected a PrismError');
}

describe('by.role', () => {
  it('builds a role locator without optional fields when none are given', () => {
    expect(by.role('button')).toEqual({ kind: 'role', role: 'button' });
  });

  it('turns a string name into a substring TextMatch', () => {
    expect(by.role('button', { name: 'Sign in' })).toEqual({
      kind: 'role',
      role: 'button',
      name: { text: 'Sign in' },
    });
  });

  it('keeps exact on the name', () => {
    expect(by.role('link', { name: 'Home', exact: true })).toEqual({
      kind: 'role',
      role: 'link',
      name: { text: 'Home', exact: true },
    });
  });

  it('turns a RegExp name into a regex TextMatch', () => {
    expect(by.role('heading', { name: /^orders$/i })).toEqual({
      kind: 'role',
      role: 'heading',
      name: { regex: { source: '^orders$', flags: 'i' } },
    });
    expect(by.role('heading', { name: /x/ }).name).toEqual({ regex: { source: 'x' } });
  });

  it('copies nth, filter and includeWebContent', () => {
    expect(
      by.role('textbox', { nth: -1, filter: { visible: true }, includeWebContent: true }),
    ).toEqual({
      kind: 'role',
      role: 'textbox',
      nth: -1,
      filter: { visible: true },
      includeWebContent: true,
    });
  });

  it('rejects roles outside protocol 1.0 with a hint', () => {
    const err = thrown(() => by.role('treeitem' as KnownRole));
    expect(err.code).toBe('invalid-request');
    expect(err.message).toMatch(/not a protocol 1.0 role.*KNOWN_ROLES/);
  });

  it('rejects exact without a name', () => {
    expect(() => by.role('button', { exact: true })).toThrow(/no name was given/);
  });

  it('rejects a non-integer nth', () => {
    expect(thrown(() => by.role('button', { nth: 1.5 })).message).toMatch(/nth must be an integer/);
  });
});

describe('by.text and by.label', () => {
  it('build text and label locators', () => {
    expect(by.text('My orders')).toEqual({ kind: 'text', text: 'My orders' });
    expect(by.label('Email', { exact: true })).toEqual({
      kind: 'label',
      text: 'Email',
      exact: true,
    });
    expect(by.text(/^Order #\d+$/, { nth: 0 })).toEqual({
      kind: 'text',
      regex: { source: '^Order #\\d+$' },
      nth: 0,
    });
  });

  it('rejects empty or whitespace-only text', () => {
    expect(thrown(() => by.text('')).code).toBe('invalid-request');
    expect(() => by.label(' \u00A0\u200B')).toThrow(/empty after whitespace normalisation/);
  });

  it('rejects regex flags other than i', () => {
    const err = thrown(() => by.text(/a/g));
    expect(err.code).toBe('invalid-request');
    expect(err.message).toMatch(/flags "g".*only "i"/);
    expect(() => by.label(/a/iu)).toThrow(/only "i"/);
  });

  it('rejects exact with a regex', () => {
    expect(() => by.text(/a/, { exact: true })).toThrow(/Anchor the regex/);
  });

  it('rejects values that are neither string nor RegExp', () => {
    expect(() => by.text(42 as unknown as string)).toThrow(/string or RegExp/);
  });
});

describe('by.testId and by.css', () => {
  it('build locators', () => {
    expect(by.testId('sign_in')).toEqual({ kind: 'testId', value: 'sign_in' });
    expect(by.css('form button[type=submit]', { nth: 0 })).toEqual({
      kind: 'css',
      selector: 'form button[type=submit]',
      nth: 0,
    });
  });

  it('by.css rejects includeWebContent, which CSS never uses', () => {
    const err = thrown(() => by.css('a', { includeWebContent: true }));
    expect(err.code).toBe('invalid-request');
    expect(err.message).toMatch(/CSS is evaluated by the browser on the DOM/);
  });

  it('reject empty values', () => {
    expect(thrown(() => by.testId('')).code).toBe('invalid-request');
    expect(() => by.css('  ')).toThrow(/selector is empty/);
  });
});

describe('by.platform', () => {
  it('keeps only the branches given', () => {
    const loc = by.platform({
      android: by.testId('sign_in'),
      ios: undefined,
      default: by.text('Sign in'),
    });
    expect(loc).toEqual({
      kind: 'platform',
      android: { kind: 'testId', value: 'sign_in' },
      default: { kind: 'text', text: 'Sign in' },
    });
    expect('ios' in loc).toBe(false);
  });

  it('nests and carries options', () => {
    const loc = by.platform({ web: by.platform({ default: by.css('a') }) }, { nth: 1 });
    expect(loc).toEqual({
      kind: 'platform',
      web: { kind: 'platform', default: { kind: 'css', selector: 'a' } },
      nth: 1,
    });
    expect(isResolvedLocator(loc)).toBe(false);
  });

  it('rejects a definition with no branch', () => {
    expect(thrown(() => by.platform({})).message).toMatch(
      /at least one of web, android, ios or default/,
    );
  });

  it('returns plain JSON data', () => {
    const loc: Locator = by.platform({
      web: by.role('button', { name: /sign in/i }),
      android: by.testId('sign_in'),
    });
    expect(JSON.parse(JSON.stringify(loc))).toEqual(loc);
  });
});
