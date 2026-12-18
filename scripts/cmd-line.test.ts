import { describe, expect, it } from 'vitest';

import { commandLine, quoteForCmd } from './cmd-line.mjs';

describe('quoteForCmd', () => {
  it('leaves plain arguments alone', () => {
    expect(quoteForCmd('--version')).toBe('--version');
    expect(quoteForCmd('C:\\Users\\ci\\pack.tgz')).toBe('C:\\Users\\ci\\pack.tgz');
    expect(quoteForCmd('C:\\dir\\')).toBe('C:\\dir\\');
  });

  it('quotes spaces and cmd.exe metacharacters', () => {
    expect(quoteForCmd('C:\\A B\\x.tgz')).toBe('"C:\\A B\\x.tgz"');
    expect(quoteForCmd('a&b')).toBe('"a&b"');
    expect(quoteForCmd('a|b<c>d^e(f)!g')).toBe('"a|b<c>d^e(f)!g"');
    expect(quoteForCmd('')).toBe('""');
  });

  it('doubles trailing backslashes inside quotes, so the closing quote is not escaped', () => {
    expect(quoteForCmd('C:\\A B\\')).toBe('"C:\\A B\\\\"');
    expect(quoteForCmd('C:\\A B\\\\')).toBe('"C:\\A B\\\\\\\\"');
    expect(quoteForCmd('C:\\A B\\x')).toBe('"C:\\A B\\x"');
  });

  it.each([
    ['%', 'C:\\Users\\%USERNAME%\\x'],
    ['"', 'say "hi"'],
    ['\\n', 'a\nb'],
    ['\\r', 'a\rb'],
    ['\\u0000', 'a\0b'],
  ])('refuses %s, which cmd.exe changes even inside quotes', (_, arg) => {
    expect(() => quoteForCmd(arg)).toThrow(/^Cannot pass .* to cmd\.exe: it contains .*Use a path/);
  });
});

describe('commandLine', () => {
  it('joins the quoted command and arguments', () => {
    expect(commandLine('C:\\A B\\prism.cmd', ['--version'])).toBe('"C:\\A B\\prism.cmd" --version');
  });
});
