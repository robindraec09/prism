import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_EXPECT_TIMEOUT_MS,
  HOST_ERROR_CODES,
  PrismAssertionError,
  PrismError,
  by,
  expect as prismExpect,
  setAutoWaitDefaults,
} from '../index.js';
import { fakeSession, n, payButton, rejection, screen, track } from './fake-session.test-helper.js';

const pay = by.role('button', { name: 'Pay' });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Runs an assertion to its end under fake timers and returns how it settled. */
async function settle(promise: Promise<void>, ms = DEFAULT_EXPECT_TIMEOUT_MS) {
  const run = track(promise);
  await vi.advanceTimersByTimeAsync(ms);
  expect(run.done()).toBe(true);
  return run;
}

describe('expect: toBeVisible / toBeHidden', () => {
  it('passes at once when the element is visible', async () => {
    const fake = fakeSession();
    await prismExpect(fake.session, pay).toBeVisible();
    expect(fake.trees).toHaveLength(1);
  });

  it('passes once the element appears', async () => {
    const fake = fakeSession({ roots: [screen(), screen(), screen(payButton())] });
    const run = track(prismExpect(fake.session, pay).toBeVisible());
    await vi.advanceTimersByTimeAsync(49);
    expect(run.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.done()).toBe(true);
    expect(run.value()).toBeUndefined();
  });

  it('fails after the default 5 s with expected, received and snapshot facts', async () => {
    const fake = fakeSession({ roots: [screen(payButton({ visible: false, onScreen: false }))] });
    const run = track(prismExpect(fake.session, pay).toBeVisible());
    await vi.advanceTimersByTimeAsync(4_999);
    expect(run.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = run.error();
    expect(error.code).toBe('assertion-failed');
    expect(error.retryable).toBe(false);
    expect(error.message).toMatch(
      /^expect\(role=button name~"Pay"\)\.toBeVisible\(\) failed after 5\.0s \(timeout 5\.0s, \d+ checks\)\. Expected: visible\. Received: hidden\. Last snapshot abc\.s-\d+: 1 match, button "Pay" \(hidden, off-screen, enabled\)\. Wait for the screen/,
    );
    expect(error.details).toMatchObject({
      matcher: 'toBeVisible',
      negated: false,
      expected: 'visible',
      received: 'hidden',
      timeoutMs: 5_000,
      total: 1,
      node: { nodeId: 'pay', visible: false, onScreen: false },
    });
  });

  it('fails toBeVisible when nothing matches, saying so', async () => {
    const fake = fakeSession({ roots: [screen()] });
    const run = await settle(prismExpect(fake.session, pay).toBeVisible({ timeoutMs: 100 }), 100);
    expect(run.error().message).toContain('Received: no element matched.');
  });

  it('toBeHidden passes when nothing matches or the match is hidden', async () => {
    await prismExpect(fakeSession({ roots: [screen()] }).session, pay).toBeHidden();
    await prismExpect(
      fakeSession({ roots: [screen(payButton({ visible: false }))] }).session,
      pay,
    ).toBeHidden();
    await prismExpect(fakeSession({ roots: [screen()] }).session, pay).not.toBeVisible();
  });

  it('toBeHidden fails while the element stays visible', async () => {
    const fake = fakeSession();
    const run = await settle(prismExpect(fake.session, pay).toBeHidden({ timeoutMs: 300 }), 300);
    expect(run.error().message).toContain(
      'expect(role=button name~"Pay").not.toBeVisible() failed after 300ms',
    );
    expect(run.error().message).toContain('Expected: not visible. Received: visible.');
  });

  it('not.toBeHidden is toBeVisible', async () => {
    await prismExpect(fakeSession().session, pay).not.toBeHidden();
  });

  it('fails at once with ambiguous when several elements match', async () => {
    const fake = fakeSession({
      roots: [screen(payButton(), n('p2', { role: 'button', name: 'Pay later' }))],
    });
    const run = track(prismExpect(fake.session, pay).toBeVisible());
    await vi.advanceTimersByTimeAsync(0);
    const error = run.error();
    expect(error.code).toBe('ambiguous');
    expect(error.message).toContain('matched 2 elements (button "Pay"; button "Pay later")');
    expect(error.message).toContain('toHaveCount()');
  });
});

describe('expect: toHaveText', () => {
  const total = (text: string) => screen(n('t', { role: 'text', testId: 'total', text }));

  it('passes on the normalised whole text, after it changes', async () => {
    const fake = fakeSession({ roots: [total('Pending'), total('  €42.00 ')] });
    const run = track(prismExpect(fake.session, by.testId('total')).toHaveText('€42.00'));
    await vi.advanceTimersByTimeAsync(0);
    expect(run.done()).toBe(true);
    expect(run.value()).toBeUndefined();
  });

  it('fails with expected and received text', async () => {
    const fake = fakeSession({ roots: [total('Pending')] });
    const run = await settle(
      prismExpect(fake.session, by.testId('total')).toHaveText('Paid', { timeoutMs: 200 }),
      200,
    );
    const error = run.error();
    expect(error.message).toContain('expect(testId="total").toHaveText("Paid") failed after 200ms');
    expect(error.message).toContain('Expected: text "Paid". Received: text "Pending".');
    expect(error.details).toMatchObject({ expected: 'text "Paid"', received: 'text "Pending"' });
  });

  it('is case-sensitive by default; exact: false and regexes loosen it', async () => {
    const fake = fakeSession({ roots: [total('Total: PAID')] });
    const strict = await settle(
      prismExpect(fake.session, by.testId('total')).toHaveText('paid', { timeoutMs: 0 }),
      0,
    );
    expect(strict.error().code).toBe('assertion-failed');
    await prismExpect(fake.session, by.testId('total')).toHaveText('paid', { exact: false });
    await prismExpect(fake.session, by.testId('total')).toHaveText(/paid$/i);
    await prismExpect(fake.session, by.testId('total')).not.toHaveText('Pending');
  });

  it('falls back to the accessible name when a node has no text', async () => {
    await prismExpect(fakeSession().session, pay).toHaveText('Pay');
  });

  it('needs the element to exist, also under not', async () => {
    const fake = fakeSession({ roots: [screen()] });
    const run = await settle(
      prismExpect(fake.session, by.testId('total')).not.toHaveText('x', { timeoutMs: 100 }),
      100,
    );
    expect(run.error().message).toContain('Received: no element matched.');
    expect(run.error().message).toContain('Nothing matched the locator');
  });
});

describe('expect: toHaveValue', () => {
  it('passes and fails on the value', async () => {
    const fake = fakeSession({
      roots: [screen(n('e', { role: 'textbox', name: 'Email', value: 'ada@example.com' }))],
    });
    await prismExpect(fake.session, by.label('Email')).toHaveValue('ada@example.com');
    const run = await settle(
      prismExpect(fake.session, by.label('Email')).toHaveValue('bob@example.com', { timeoutMs: 0 }),
      0,
    );
    expect(run.error().message).toContain(
      'Expected: value "bob@example.com". Received: value "ada@example.com".',
    );
  });

  it('never matches or reveals a password field', async () => {
    const fake = fakeSession({
      roots: [screen(n('p', { role: 'textbox', name: 'Password', password: true }))],
    });
    const run = await settle(
      prismExpect(fake.session, by.label('Password')).toHaveValue('x', { timeoutMs: 0 }),
      0,
    );
    expect(run.error().message).toContain('a password field, whose value cannot be read');
  });
});

describe('expect: toBeEnabled', () => {
  it('passes once the element is enabled', async () => {
    const fake = fakeSession({
      roots: [screen(payButton({ enabled: false })), screen(payButton())],
    });
    const run = track(prismExpect(fake.session, pay).toBeEnabled());
    await vi.advanceTimersByTimeAsync(0);
    expect(run.done()).toBe(true);
    expect(fake.trees).toHaveLength(2);
  });

  it('fails while disabled, and not.toBeEnabled passes', async () => {
    const fake = fakeSession({ roots: [screen(payButton({ enabled: false }))] });
    const run = await settle(prismExpect(fake.session, pay).toBeEnabled({ timeoutMs: 100 }), 100);
    expect(run.error().message).toContain('Expected: enabled. Received: disabled.');
    await prismExpect(fake.session, pay).not.toBeEnabled();
  });
});

describe('expect: toHaveCount', () => {
  const list = (k: number) =>
    screen(
      ...Array.from({ length: k }, (_, i) => n(`i${i}`, { role: 'listitem', name: `Row ${i}` })),
    );

  it('passes once the count matches', async () => {
    const fake = fakeSession({ roots: [list(1), list(3)] });
    await prismExpect(fake.session, by.role('listitem')).toHaveCount(3);
    expect(fake.trees).toHaveLength(2);
    await prismExpect(fake.session, by.role('listitem')).not.toHaveCount(0);
    await prismExpect(fakeSession({ roots: [screen()] }).session, by.role('listitem')).toHaveCount(
      0,
    );
  });

  it('fails with the count found', async () => {
    const fake = fakeSession({ roots: [list(2)] });
    const run = await settle(
      prismExpect(fake.session, by.role('listitem')).toHaveCount(3, { timeoutMs: 100 }),
      100,
    );
    expect(run.error().message).toContain('toHaveCount(3) failed after 100ms');
    expect(run.error().message).toContain('Expected: 3 elements. Received: 2 elements.');
  });

  it('rejects a bad count', async () => {
    const error = await rejection(prismExpect(fakeSession().session, pay).toHaveCount(-1));
    expect(error.code).toBe('invalid-request');
  });
});

describe('expect: lookups, binding, config and abort', () => {
  it('accepts a bound locator', async () => {
    const fake = fakeSession();
    await prismExpect({ session: fake.session, locator: pay }).toBeVisible();
  });

  it('keeps polling through retryable lookup errors', async () => {
    const stale = new PrismError({ code: 'stale-snapshot', message: 'evicted.' });
    const fake = fakeSession({ treeErrors: [stale] });
    const run = track(prismExpect(fake.session, pay).toBeVisible());
    await vi.advanceTimersByTimeAsync(0);
    expect(run.done()).toBe(true);
    expect(fake.trees).toHaveLength(2);
  });

  it('reports the last lookup error when lookups never succeed', async () => {
    const stale = new PrismError({ code: 'stale-snapshot', message: 'evicted.' });
    const fake = fakeSession({ treeErrors: Array.from({ length: 100 }, () => stale) });
    const run = await settle(prismExpect(fake.session, pay).toBeVisible({ timeoutMs: 100 }), 100);
    expect(run.error().message).toContain(
      'Received: no answer: the last lookup failed with stale-snapshot.',
    );
    expect(run.error().message).toContain('Last error: evicted.');
  });

  it('fails at once on a lookup error that waiting cannot fix', async () => {
    const fake = fakeSession();
    const run = track(prismExpect(fake.session, by.css('button')).toBeVisible());
    await vi.advanceTimersByTimeAsync(0);
    expect(run.error().code).toBe('unsupported');
    expect(run.error().message).toContain(
      'expect(css="button").toBeVisible() could not look up the element',
    );
  });

  it('uses the configured expect timeout', async () => {
    const previous = setAutoWaitDefaults({ expectTimeoutMs: 50 });
    try {
      const fake = fakeSession({ roots: [screen()] });
      const run = await settle(prismExpect(fake.session, pay).toBeVisible(), 50);
      expect(run.error().details['timeoutMs']).toBe(50);
    } finally {
      setAutoWaitDefaults(previous);
    }
  });

  it('is cancelled by its signal', async () => {
    const fake = fakeSession({ roots: [screen()] });
    const controller = new AbortController();
    const run = track(prismExpect(fake.session, pay).toBeVisible({ signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(run.error().code).toBe('cancelled');
    expect(run.error().message).toContain(
      'expect(role=button name~"Pay").toBeVisible() was cancelled',
    );
  });

  it('needs a locator', () => {
    const fake = fakeSession();
    expect(() => (prismExpect as (s: unknown) => unknown)(fake.session)).toThrow(
      'expect() needs a locator',
    );
  });
});

describe('expect: review follow-ups', () => {
  it('fails with a PrismAssertionError carrying expected and actual', async () => {
    const fake = fakeSession({
      roots: [screen(n('t', { role: 'text', testId: 'total', text: 'Pending' }))],
    });
    const run = await settle(
      prismExpect(fake.session, by.testId('total')).toHaveText('Paid', { timeoutMs: 0 }),
      0,
    );
    const error = run.error();
    expect(error).toBeInstanceOf(PrismAssertionError);
    expect(error.code).toBe(HOST_ERROR_CODES.ASSERTION_FAILED);
    const assertion = error as PrismAssertionError;
    expect(assertion.expected).toBe('Paid');
    expect(assertion.actual).toBe('Pending');
    expect(assertion.matcher).toBe('toHaveText');
    expect(assertion.negated).toBe(false);
  });

  it('toBeHidden passes when several matches are all hidden', async () => {
    const fake = fakeSession({
      roots: [
        screen(
          payButton({ visible: false }),
          n('p2', { role: 'button', name: 'Pay later', visible: false }),
        ),
      ],
    });
    await prismExpect(fake.session, pay).toBeHidden();
    await prismExpect(fake.session, pay).not.toBeVisible();
  });

  it('toBeHidden fails while one of several matches is visible, without ambiguous', async () => {
    const fake = fakeSession({
      roots: [
        screen(payButton({ visible: false }), n('p2', { role: 'button', name: 'Pay later' })),
      ],
    });
    const run = await settle(prismExpect(fake.session, pay).toBeHidden({ timeoutMs: 100 }), 100);
    expect(run.error().code).toBe('assertion-failed');
    expect(run.error().message).toContain('Received: 1 of 2 matches visible.');
  });

  it('not.toHaveValue on a password field fails too', async () => {
    const fake = fakeSession({
      roots: [screen(n('p', { role: 'textbox', name: 'Password', password: true }))],
    });
    const run = await settle(
      prismExpect(fake.session, by.label('Password')).not.toHaveValue('x', { timeoutMs: 0 }),
      0,
    );
    expect(run.error().code).toBe('assertion-failed');
    expect(run.error().message).toContain('a password field, whose value cannot be read');
    expect(run.error().message).toContain('fails with and without .not');
  });

  it('toHaveText does not use the label of a text field as its text', async () => {
    const fake = fakeSession({ roots: [screen(n('e', { role: 'textbox', name: 'Email' }))] });
    const run = await settle(
      prismExpect(fake.session, by.label('Email')).toHaveText('Email', { timeoutMs: 0 }),
      0,
    );
    expect(run.error().message).toContain('Received: no text.');
  });

  it('gives each lookup the time left and stops waiting for one that never answers', async () => {
    const fake = fakeSession({ hang: ['tree'] });
    const run = track(prismExpect(fake.session, pay).toBeVisible({ timeoutMs: 2_000 }));
    await vi.advanceTimersByTimeAsync(3_999);
    expect(fake.trees[0]?.timeoutMs).toBe(2_000);
    expect(run.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.error().code).toBe('timeout');
    expect(run.error().message).toContain('could not look up the element');
  });

  it('is cancelled at once while a lookup hangs', async () => {
    const fake = fakeSession({ hang: ['tree'] });
    const controller = new AbortController();
    const run = track(prismExpect(fake.session, pay).toBeVisible({ signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(run.error().code).toBe('cancelled');
  });

  it('setAutoWaitDefaults rejects unknown keys', () => {
    expect(() => setAutoWaitDefaults({ actionTimeout: 5 } as never)).toThrow(
      'setAutoWaitDefaults() has no option "actionTimeout"',
    );
  });
});
