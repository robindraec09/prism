/**
 * Cookie masking cost (P0-25e): registering cookie pairs and masking output with many of them,
 * as a load test's virtual users produce (every jar cookie is registered as a pair).
 *
 *   pnpm exec vitest bench --run benchmarks/cookie-mask/
 *
 * Results are in docs/design/runner.md §7. Hard upper bounds live in the unit tests
 * (packages/core/src/secrets.test.ts, cookie-mask.test.ts).
 */
import { bench, describe } from 'vitest';

import { maskCookieHeader } from '../../packages/core/src/cookie-mask.js';
import { MaskingBuffer } from '../../packages/core/src/runner/output.js';
import { SecretRegistry } from '../../packages/core/src/secrets.js';

const PAIRS = 10_000;
const ONCE = { iterations: 3, time: 0, warmupIterations: 1, warmupTime: 0 };

/** A registry with `PAIRS` cookies: one value per name, or every value under one name. */
function registry(shape: 'names' | 'values'): SecretRegistry {
  const reg = new SecretRegistry();
  for (let i = 0; i < PAIRS; i++) {
    if (shape === 'names') reg.addCookie(`c${i}`, `v${i}`);
    else reg.addCookie('sid', `v${i}`);
  }
  return reg;
}

/** About 1 MB of log lines, some of which print registered cookies. */
function output(shape: 'names' | 'values'): string {
  const lines: string[] = [];
  let size = 0;
  for (let i = 0; size < 1_000_000; i++) {
    const cookie = shape === 'names' ? `c${i % PAIRS}=v${i % PAIRS}` : `sid=v${i % PAIRS}`;
    const line = `[vu ${i}] GET /orders/${i} 200 in 12 ms, cookie ${cookie}; theme=dark\n`;
    lines.push(line);
    size += line.length;
  }
  return lines.join('');
}

describe('register 10,000 cookie pairs', () => {
  bench('10,000 values of one name', () => void registry('values'), ONCE);
  bench('10,000 names', () => void registry('names'), ONCE);
});

for (const shape of ['names', 'values'] as const) {
  const reg = registry(shape);
  const text = output(shape);
  const chunks = text.split('\n').slice(0, 10_000);
  describe(`mask with 10,000 pairs (${shape === 'names' ? '10,000 names' : 'one name'})`, () => {
    bench('1 MB at once', () => void reg.mask(text), ONCE);
    bench(
      '10,000 console.log chunks through MaskingBuffer',
      () => {
        const buffer = new MaskingBuffer(reg);
        for (const chunk of chunks) buffer.push(`${chunk}\n`);
        buffer.flush();
      },
      ONCE,
    );
  });
}

describe('cookies printed as JSON (P0-33), 10,000 names', () => {
  const reg = registry('names');
  const lines: string[] = [];
  let size = 0;
  for (let i = 0; size < 1_000_000; i++) {
    const cookie = { name: `c${i % PAIRS}`, value: `x${i}`, domain: 'localhost', path: '/' };
    const line = `[vu ${i}] cookie ${JSON.stringify(cookie)}\n`;
    lines.push(line);
    size += line.length;
  }
  const text = lines.join('');
  const pretty = JSON.stringify(
    lines.slice(0, 5_000).map((_, i) => ({ name: `c${i}`, value: `x${i}`, path: '/' })),
    null,
    2,
  );
  bench('1 MB of JSON lines at once', () => void reg.mask(text), ONCE);
  bench(
    `${Math.round(pretty.length / 1000)} KB of pretty-printed JSON at once`,
    () => void reg.mask(pretty),
    ONCE,
  );
});

describe('Cookie header without "="', () => {
  const spaces = ' '.repeat(100_000);
  bench('100 KB of spaces', () => void maskCookieHeader('cookie', spaces), ONCE);
});
