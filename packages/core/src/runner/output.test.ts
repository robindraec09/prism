import { describe, expect, it } from 'vitest';

import { SecretRegistry } from '../secrets.js';
import { MaskingBuffer, appendTail } from './output.js';

const registry = (...secrets: string[]) => {
  const r = new SecretRegistry();
  for (const s of secrets) r.add(s);
  return r;
};

describe('MaskingBuffer', () => {
  it('masks a secret split across chunks', () => {
    const buffer = new MaskingBuffer(registry('hunter2-split'));
    const out = [
      buffer.push('password: hunt'),
      buffer.push('er2-sp'),
      buffer.push('lit\nnext line\n'),
      buffer.flush(),
    ].join('');
    expect(out).toBe('password: ***\nnext line\n');
  });

  it('never emits a prefix of a secret that a later chunk could complete', () => {
    const secret = 'tok-0123456789';
    const buffer = new MaskingBuffer(registry(secret));
    const emitted: string[] = [];
    // One character at a time: the worst case for splitting.
    for (const c of `a ${secret} b`) emitted.push(buffer.push(c));
    emitted.push(buffer.flush());
    expect(emitted.join('')).toBe('a *** b');
    for (const piece of emitted) expect(secret.startsWith(piece) && piece.length > 3).toBe(false);
  });

  it('passes text straight through when there are no secrets', () => {
    const buffer = new MaskingBuffer(new SecretRegistry());
    expect(buffer.push('abc')).toBe('abc');
    expect(buffer.flush()).toBe('');
  });

  it('masks what it held back with secrets registered later', () => {
    const r = registry('first-secret');
    const buffer = new MaskingBuffer(r);
    expect(buffer.push('x late-secr')).toBe('');
    r.add('late-secret');
    expect(buffer.push('et\n') + buffer.flush()).toBe('x ***\n');
  });
});

describe('MaskingBuffer with cookie pairs', () => {
  it('masks a short cookie pair split across chunks, and not a longer value', () => {
    const r = new SecretRegistry();
    r.addCookie('sid', '7');
    const buffer = new MaskingBuffer(r);
    const emitted: string[] = [];
    for (const c of 'a sid=7; b sid=70 c 7\n') emitted.push(buffer.push(c));
    emitted.push(buffer.flush());
    expect(emitted.join('')).toBe('a sid=***; b sid=70 c 7\n');
  });
});

describe('appendTail', () => {
  it('masks before trimming and drops the partial first line', () => {
    const r = registry('sensitive-value');
    // The trim falls inside the secret: without masking first, a fragment would stay.
    const text = `line one sensitive-value\n${'x'.repeat(30)}\nlast line\n`;
    const tail = appendTail('', text, 50, r);
    expect(tail).not.toMatch(/sensitive|value/);
    expect(tail).toBe(`${'x'.repeat(30)}\nlast line\n`);
  });

  it('masks a secret split between two appends', () => {
    const r = registry('split-secret');
    let tail = appendTail('', 'error: split-', 4_000, r);
    tail = appendTail(tail, 'secret here\n', 4_000, r);
    expect(tail).toBe('error: *** here\n');
  });

  it('drops everything when the kept part has no line start', () => {
    expect(appendTail('', 'y'.repeat(100), 10, new SecretRegistry())).toBe('');
  });
});
