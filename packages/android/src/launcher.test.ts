import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLineMasker, generateToken, waitForReady } from './launcher.js';

describe('generateToken', () => {
  it('returns 32 random bytes as base64url', () => {
    const a = generateToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateToken()).not.toBe(a);
  });
});

describe('waitForReady', () => {
  it('resolves on the ready line across chunk boundaries and masks the token', async () => {
    const out = new PassThrough();
    const lines: string[] = [];
    const ready = waitForReady(out, 1000, ['SECRET'], (l) => lines.push(l));
    out.write('started with SECRET\nPRISM_AGENT_READY port=71');
    out.write('00 instance=k7q2xm4p protocol=1.0.0\r\n');
    await expect(ready).resolves.toEqual({ port: 7100, instanceId: 'k7q2xm4p', protocol: '1.0.0' });
    expect(lines[0]).toBe('started with ***');
  });

  it('rejects with masked output when the instrumentation exits first', async () => {
    const out = new PassThrough();
    const ready = waitForReady(out, 1000, ['SECRET']);
    out.end('INSTRUMENTATION_RESULT: shortMsg=Process crashed SECRET\n');
    await expect(ready).rejects.toThrow(/exited before it was ready[\s\S]*Process crashed \*\*\*/);
  });

  it('times out', async () => {
    const out = new PassThrough();
    await expect(waitForReady(out, 20)).rejects.toThrow(/within 20 ms/);
  });
});

describe('createLineMasker', () => {
  it('masks a secret split across chunks', () => {
    const lines: string[] = [];
    const m = createLineMasker(['SECRETTOKEN'], (l) => lines.push(l));
    m.push('arg -e prismToken SECR');
    m.push(Buffer.from('ETTOKEN done\r\nnext line SECRET'));
    m.push('TOKEN');
    m.flush();
    expect(lines).toEqual(['arg -e prismToken *** done', 'next line ***']);
    expect(lines.join('\n')).not.toContain('SECR');
  });

  it('bounds the carry-over for output without newlines and still masks across the cut', () => {
    const secret = 'S'.repeat(40);
    const lines: string[] = [];
    const m = createLineMasker([secret], (l) => lines.push(l), 100);
    // 95 filler characters, then a secret split over two chunks so it crosses the 100-char cap.
    m.push('x'.repeat(95) + secret.slice(0, 20));
    m.push(secret.slice(20) + 'y'.repeat(200));
    m.flush();
    const all = lines.join('');
    expect(all).not.toContain('SSSSS');
    expect(all).toBe('x'.repeat(95) + '***' + 'y'.repeat(200));
    expect(lines.length).toBeLessThan(10);
    for (const l of lines.slice(0, -1)) expect(l.length).toBeLessThan(200);
  });

  it('keeps memory bounded for a long stream without newlines', () => {
    let emitted = 0;
    const m = createLineMasker(['TOKEN'], (l) => (emitted += l.length));
    for (let i = 0; i < 100; i++) m.push('a'.repeat(10_000));
    m.flush();
    expect(emitted).toBe(1_000_000);
  });
});
