import type { RunResult, TestAttemptResult, TestCaseInfo, TestCaseResult } from '@prismtest/core';
import { describe, expect, it } from 'vitest';

import { listReporter } from './list-reporter.js';

const info = (title: string, retries = 0): TestCaseInfo => ({
  id: `cart.test.ts#${title}`,
  file: '/repo/tests/cart.test.ts',
  relativeFile: 'cart.test.ts',
  title,
  titlePath: ['cart', title],
  location: { file: '/repo/tests/cart.test.ts', line: 7, column: 3 },
  retries,
  timeoutMs: 30_000,
});

const attempt = (
  n: number,
  status: TestAttemptResult['status'],
  errors: TestAttemptResult['errors'] = [],
): TestAttemptResult => ({
  attempt: n,
  status,
  durationMs: 12,
  startTime: 0,
  errors,
  workerIndex: 0,
  stdout: [],
  stderr: [],
});

function capture(options: { color?: boolean; isTTY?: boolean; env?: Record<string, string> } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const reporter = listReporter({
    ...(options.color === undefined ? {} : { color: options.color }),
    stdout: { write: (t) => out.push(t), isTTY: options.isTTY ?? false },
    stderr: { write: (t) => err.push(t) },
    env: options.env ?? {},
  });
  return { reporter, out, err };
}

describe('listReporter', () => {
  it('prints one line per attempt, failures with expected/received, and a summary', async () => {
    const { reporter, out, err } = capture();
    const failed = info('pays', 1);
    const flaky = info('adds', 1);
    const assertion = {
      name: 'PrismAssertionError',
      message: 'expect(testId="total").toHaveText("Paid") failed after 5.0s.',
      code: 'assertion-failed',
      isAssertion: true,
      expected: "'Paid'",
      actual: "'Pending'",
    };
    await reporter.onBegin?.({
      testDir: '/repo/tests',
      files: ['/repo/tests/cart.test.ts'],
      workers: 1,
      shard: { current: 1, total: 2 },
      startTime: 0,
    });
    await reporter.onTestEnd?.(flaky, attempt(0, 'failed', [{ name: 'Error', message: 'first try' }]));
    await reporter.onOutput?.({ stream: 'stdout', text: 'partial line' });
    await reporter.onTestEnd?.(flaky, attempt(1, 'passed'));
    await reporter.onOutput?.({ stream: 'stderr', text: 'warning\n' });
    await reporter.onTestEnd?.(failed, attempt(0, 'timedOut', [{ name: 'PrismError', message: 'timed out' }]));
    await reporter.onTestEnd?.(failed, attempt(1, 'failed', [assertion]));
    await reporter.onTestEnd?.(info('later'), attempt(0, 'skipped'));
    await reporter.onTestEnd?.(info('ok'), attempt(0, 'passed'));
    const tests: TestCaseResult[] = [
      { ...flaky, outcome: 'flaky', attempts: [], durationMs: 24 },
      {
        ...failed,
        outcome: 'failed',
        attempts: [
          attempt(0, 'timedOut', [{ name: 'PrismError', message: 'timed out' }]),
          attempt(1, 'failed', [assertion]),
        ],
        durationMs: 24,
      },
    ];
    const result: RunResult = {
      status: 'failed',
      tests,
      errors: [{ relativeFile: 'broken.test.ts', error: { name: 'SyntaxError', message: 'Unexpected token' } }],
      stats: { total: 4, passed: 1, failed: 1, flaky: 1, skipped: 1 },
      startTime: 0,
      durationMs: 1500,
      testDir: '/repo/tests',
      files: [],
      workers: 1,
    };
    await reporter.onEnd?.(result);
    const text = out.join('');
    expect(text).toContain('Running 1 test file with 1 worker, shard 1/2\n');
    expect(text).toContain('  retry cart.test.ts > cart > adds (12ms)\n');
    // Test output that did not end its line does not swallow ours.
    expect(text).toContain('partial line\n  flaky cart.test.ts > cart > adds (retry 1) (12ms)\n');
    expect(text).toContain('  retry cart.test.ts > cart > pays (12ms)\n');
    expect(text).toContain('  FAIL  cart.test.ts > cart > pays (retry 1) (12ms)\n');
    expect(text).toContain('  skip  cart.test.ts > cart > later\n');
    expect(text).toContain('  ok    cart.test.ts > cart > ok (12ms)\n');
    expect(text).toContain('Failed (1):');
    expect(text).toContain('  1) cart.test.ts > cart > pays (cart.test.ts:7:3)');
    expect(text).toContain('     Attempt 1 (timed out):\n     PrismError: timed out');
    expect(text).toContain("     Expected: 'Paid'\n     Received: 'Pending'");
    expect(text).toContain('Flaky (1):');
    expect(text).toContain('Errors outside tests (1):\n\n  broken.test.ts: SyntaxError: Unexpected token');
    expect(text).toMatch(/1 passed, 1 flaky, 1 failed, 1 skipped, 1 error \(1\.5s\)\n$/);
    expect(err).toEqual(['warning\n']);
    // No colour when the stream is not a TTY.
    expect(text).not.toContain('\u001b[');
  });

  it('colours a TTY unless NO_COLOR is set, and FORCE_COLOR wins', async () => {
    const result: RunResult = {
      status: 'passed',
      tests: [],
      errors: [],
      stats: { total: 1, passed: 1, failed: 0, flaky: 0, skipped: 0 },
      startTime: 0,
      durationMs: 3,
      testDir: '/',
      files: [],
      workers: 1,
    };
    const tty = capture({ isTTY: true });
    await tty.reporter.onEnd?.(result);
    expect(tty.out.join('')).toContain('\u001b[32m1 passed\u001b[0m');
    const noColor = capture({ isTTY: true, env: { NO_COLOR: '1' } });
    await noColor.reporter.onEnd?.(result);
    expect(noColor.out.join('')).not.toContain('\u001b[');
    const forced = capture({ isTTY: false, env: { FORCE_COLOR: '1', NO_COLOR: '1' } });
    await forced.reporter.onEnd?.(result);
    expect(forced.out.join('')).toContain('\u001b[32m');
    const off = capture({ isTTY: true, color: false });
    await off.reporter.onEnd?.(result);
    expect(off.out.join('')).not.toContain('\u001b[');
  });

  it('prints nothing at begin when there are no files', async () => {
    const { reporter, out } = capture();
    await reporter.onBegin?.({ testDir: '/', files: [], workers: 0, startTime: 0 });
    expect(out).toEqual([]);
  });
});
