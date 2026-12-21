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
  it('masks a cookie printed as JSON in one write, compact or pretty-printed (P0-33)', () => {
    const r = new SecretRegistry();
    r.addCookie('sid', '7');
    const buffer = new MaskingBuffer(r);
    const cookie = { name: 'sid', value: '7', path: '/' };
    const out = [
      buffer.push(`${JSON.stringify(cookie)}\n`),
      buffer.push(`${JSON.stringify([cookie], null, 2)}\n`),
      buffer.flush(),
    ].join('');
    expect(out).toBe(
      '{"name":"sid","value":"***","path":"/"}\n' +
        '[\n  {\n    "name": "sid",\n    "value": "***",\n    "path": "/"\n  }\n]\n',
    );
  });

  it('masks a short cookie pair split across chunks, and not a longer value', () => {
    const r = new SecretRegistry();
    r.addCookie('sid', '7');
    const buffer = new MaskingBuffer(r);
    const emitted: string[] = [];
    for (const c of 'a sid=7; b sid=70 c 7\n') emitted.push(buffer.push(c));
    emitted.push(buffer.flush());
    expect(emitted.join('')).toBe('a sid=***; b sid=70 c 7\n');
  });

  it('masks exactly what the whole text would mask, wherever the chunks split', () => {
    const r = new SecretRegistry();
    r.addCookie('sid', '7');
    r.addCookie('consent', 'true');
    r.add('s3cret');
    const texts = [
      'aaaaxsid=7;',
      'aaaa sid=7;',
      'xsid=7',
      'a xsid=70 sid=7 ',
      '?a=1&sid=7&b',
      'x s3cret sid=7 consent=true;',
      'aaconsent=true;;',
      'Expected sid=7.',
      '`sid=7` |sid=7|',
      'a.sid=7 x',
    ];
    const wrong: string[] = [];
    for (const text of texts) {
      const whole = r.mask(text);
      for (let a = 0; a <= text.length; a++) {
        for (let b = a; b <= text.length; b++) {
          const buffer = new MaskingBuffer(r);
          const parts = [text.slice(0, a), text.slice(a, b), text.slice(b)];
          const out = parts.map((p) => buffer.push(p)).join('') + buffer.flush();
          if (out !== whole) wrong.push(`${JSON.stringify(parts)}: ${out} (whole: ${whole})`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('does not over-mask a longer name held back whole (xsid=7 in one chunk)', () => {
    const r = new SecretRegistry();
    r.addCookie('sid', '7');
    const buffer = new MaskingBuffer(r);
    expect(buffer.push('aaaaxsid=7;') + buffer.flush()).toBe('aaaaxsid=7;');
  });

  it('masks a pair at the start of the text after flush(), whose text goes to another test', () => {
    const r = new SecretRegistry();
    r.addCookie('sid', '7');
    const buffer = new MaskingBuffer(r);
    expect(buffer.push('test one ends with x') + buffer.flush()).toBe('test one ends with x');
    expect(buffer.push('sid=7;') + buffer.flush()).toBe('sid=***;');
  });

  it('masks a pair split by flush() after its "="', () => {
    const r = new SecretRegistry();
    r.addCookie('sid', '7');
    const buffer = new MaskingBuffer(r);
    expect(buffer.push('note sid=') + buffer.flush()).toBe('note sid=');
    expect(buffer.push('7; done\n') + buffer.flush()).toBe('***; done\n');
    // Split before the "=" too, and with the flush before anything else is pushed.
    expect(buffer.push('again sid') + buffer.flush()).toBe('again sid');
    expect(buffer.flush() + buffer.push('=7.') + buffer.flush()).toBe('=***.');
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
