import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AUTO_WAIT_BACKOFF_MS,
  DEFAULT_ACTION_TIMEOUT_MS,
  PrismError,
  act,
  by,
  getAutoWaitDefaults,
  setAutoWaitDefaults,
  type ActionOptions,
  type ActionResult,
  type DriverSession,
  type Target,
  type TreeOptions,
  type UiSnapshot,
} from '../index.js';
import { fakeSession, n, payButton, rejection, screen, track } from './fake-session.test-helper.js';

const obscured = new PrismError({
  code: 'not-interactable',
  reason: 'obscured',
  message: 'Button "Pay" is covered by banner "Cookies" at (200, 400).',
});
const offScreen = new PrismError({
  code: 'not-interactable',
  reason: 'off-screen',
  message: 'Button "Pay" is outside its scrollable ancestor.',
});
const staleNode = new PrismError({ code: 'stale-node', message: 'Node pay changed.' });
const noFocus = new PrismError({
  code: 'element-not-found',
  message: 'Nothing has input focus.',
  details: { focused: null },
});

const pay = by.role('button', { name: 'Pay' });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('act: success', () => {
  it('resolves, then taps the one match with the protocol checks and the time left as budget', async () => {
    const fake = fakeSession({ capabilities: ['idle.signal'] });
    const result = await act(fake.session, pay, { kind: 'tap' });
    expect(result.at).toEqual({ x: 5, y: 5 });
    expect(fake.trees).toHaveLength(1);
    expect(fake.trees[0]?.settle).toEqual({ maxWaitMs: 200, quietMs: 50 });
    expect(fake.trees[0]?.timeoutMs).toBe(10_000);
    expect(fake.actions).toHaveLength(1);
    expect(fake.actions[0]?.target).toEqual({ node: { snapshotId: 'abc.s-1', nodeId: 'pay' } });
    expect(fake.actions[0]?.options).toEqual({
      checks: { visible: true, enabled: true, onScreen: true, unobscured: true, stableMs: 0 },
      timeoutMs: 10_000,
    });
  });

  it('asks for stableMs 50 when the session does not advertise idle.signal, even if settled', async () => {
    const fake = fakeSession({ settled: true });
    await act(fake.session, pay, { kind: 'tap' });
    expect(fake.actions[0]?.options).toMatchObject({ checks: { stableMs: 50 } });
  });

  it('asks for stableMs 50 when the resolving snapshot did not settle', async () => {
    const fake = fakeSession({ settled: false });
    await act(fake.session, pay, { kind: 'tap', offset: { x: 1, y: 2 } });
    expect(fake.actions[0]?.options).toMatchObject({
      offset: { x: 1, y: 2 },
      checks: { stableMs: 50 },
    });
  });

  it('waits for the element to appear, re-resolving each attempt (0 ms, then 50 ms pause)', async () => {
    const fake = fakeSession({ roots: [screen(), screen(), screen(payButton())] });
    const run = track(act(fake.session, pay, { kind: 'tap' }));
    await vi.advanceTimersByTimeAsync(49);
    expect(run.done()).toBe(false);
    expect(fake.trees).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.done()).toBe(true);
    expect(fake.trees).toHaveLength(3);
    expect(fake.actions).toHaveLength(1);
    expect(fake.actions[0]?.target).toEqual({ node: { snapshotId: 'abc.s-3', nodeId: 'pay' } });
  });

  it('succeeds after retryable action errors, re-finding the element every time', async () => {
    const fake = fakeSession({ outcomes: [obscured, staleNode, 'ok'] });
    const run = track(act(fake.session, pay, { kind: 'tap' }));
    await vi.advanceTimersByTimeAsync(50);
    expect(run.done()).toBe(true);
    expect(run.value()).toBeDefined();
    expect(fake.actions).toHaveLength(3);
    expect(fake.trees).toHaveLength(3);
  });

  it('backs off 0, 50, 100, 250, 500 ms, then every 500 ms, with a last attempt at the deadline', async () => {
    const fake = fakeSession({ outcomes: [obscured] });
    const start = Date.now();
    const run = track(act(fake.session, pay, { kind: 'tap' }, { timeoutMs: 2_000 }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run.done()).toBe(true);
    expect(fake.actions.map((a) => a.at - start)).toEqual([
      0, 0, 50, 150, 400, 900, 1400, 1900, 2000,
    ]);
    expect(AUTO_WAIT_BACKOFF_MS).toEqual([0, 50, 100, 250, 500]);
  });

  it('makes exactly one attempt with timeoutMs 0', async () => {
    const fake = fakeSession({ outcomes: [obscured] });
    const run = track(act(fake.session, pay, { kind: 'tap' }, { timeoutMs: 0 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(run.error().code).toBe('not-interactable');
    expect(fake.actions).toHaveLength(1);
  });

  it('runs the other verbs through their driver methods', async () => {
    const fake = fakeSession();
    await act(fake.session, pay, { kind: 'doubleTap' });
    await act(fake.session, pay, { kind: 'longPress', durationMs: 900 });
    await act(fake.session, pay, { kind: 'clear' });
    await act(fake.session, pay, { kind: 'setValue', value: 3 });
    await act(fake.session, pay, { kind: 'hover' });
    expect(fake.actions.map((a) => a.verb)).toEqual([
      'doubleTap',
      'longPress',
      'clear',
      'setValue',
      'hover',
    ]);
    expect(fake.actions[1]?.options).toMatchObject({ durationMs: 900, checks: { visible: true } });
  });
});

describe('act: fail fast', () => {
  it('fails at once on a final not-interactable reason (not-editable)', async () => {
    const notEditable = new PrismError({
      code: 'not-interactable',
      reason: 'not-editable',
      message: 'button "Pay" is not a text field.',
    });
    const fake = fakeSession({ outcomes: [notEditable] });
    const run = track(act(fake.session, pay, { kind: 'type', text: 'x' }));
    await vi.advanceTimersByTimeAsync(0);
    const error = run.error();
    expect(error.code).toBe('not-interactable');
    expect(error.reason).toBe('not-editable');
    expect(error.retryable).toBe(false);
    expect(error.message).toContain(
      'type on role=button name~"Pay" failed: button "Pay" is not a text field.',
    );
    expect(fake.actions).toHaveLength(1);
  });

  it.each([['outside-within'], ['keyboard-unavailable']])(
    'fails at once on reason %s',
    async (reason) => {
      const fake = fakeSession({
        outcomes: [new PrismError({ code: 'not-interactable', reason, message: 'final.' })],
      });
      const run = track(act(fake.session, pay, { kind: 'tap' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(run.error().reason).toBe(reason);
      expect(fake.actions).toHaveLength(1);
    },
  );

  it.each([['app-crashed'], ['agent-crashed'], ['internal'], ['session-not-found']])(
    'fails at once on %s',
    async (code) => {
      const fake = fakeSession({ outcomes: [new PrismError({ code, message: 'boom.' })] });
      const run = track(act(fake.session, pay, { kind: 'tap' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(run.error().code).toBe(code);
      expect(fake.actions).toHaveLength(1);
    },
  );

  it('respects an agent that marks a normally retryable error final', async () => {
    const final = new PrismError({
      code: 'not-interactable',
      reason: 'obscured',
      message: 'x.',
      retryable: false,
    });
    const fake = fakeSession({ outcomes: [final] });
    const run = track(act(fake.session, pay, { kind: 'tap' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(run.error().code).toBe('not-interactable');
    expect(fake.actions).toHaveLength(1);
  });

  it('retries an unknown code only when it is marked retryable', async () => {
    const fake = fakeSession({
      outcomes: [new PrismError({ code: 'future-thing', message: 'x.', retryable: true }), 'ok'],
    });
    await act(fake.session, pay, { kind: 'tap' });
    expect(fake.actions).toHaveLength(2);
  });

  it('retries a retryable timeout once, then fails', async () => {
    const timeout = new PrismError({
      code: 'timeout',
      message: 'tree.get timed out.',
      cmd: 'tree.get',
    });
    const fake = fakeSession({ treeErrors: [timeout, timeout] });
    const run = track(act(fake.session, pay, { kind: 'tap' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(run.error().code).toBe('timeout');
    expect(fake.trees).toHaveLength(2);
  });

  it('fails with ambiguous when more than one element matches, listing them', async () => {
    const fake = fakeSession({
      roots: [screen(payButton(), n('pay2', { role: 'button', name: 'Pay now' }))],
    });
    const run = track(act(fake.session, pay, { kind: 'tap' }));
    await vi.advanceTimersByTimeAsync(0);
    const error = run.error();
    expect(error.code).toBe('ambiguous');
    expect(error.message).toContain(
      'matched 2 elements (button "Pay" at [0]; button "Pay now" at [1])',
    );
    expect(error.message).toContain('add nth');
    expect(error.details['total']).toBe(2);
    expect(fake.actions).toHaveLength(0);
  });

  it('fails with unsupported before waiting when the driver lacks the action', async () => {
    const fake = fakeSession({ omit: ['hover'] });
    const error = await rejection(act(fake.session, pay, { kind: 'hover' }));
    expect(error.code).toBe('unsupported');
    expect(error.details['feature']).toBe('hover');
    expect(fake.trees).toHaveLength(0);
  });

  it('rejects a missing locator for anything but type', async () => {
    const fake = fakeSession();
    expect((await rejection(act(fake.session, undefined, { kind: 'tap' }))).code).toBe(
      'invalid-request',
    );
  });
});

describe('act: timeout errors', () => {
  it('says off-screen elements cannot be scrolled into view in phase 0', async () => {
    const fake = fakeSession({ outcomes: [offScreen] });
    const run = track(act(fake.session, pay, { kind: 'tap' }, { timeoutMs: 1_000 }));
    await vi.advanceTimersByTimeAsync(1_000);
    const error = run.error();
    expect(error.code).toBe('not-interactable');
    expect(error.reason).toBe('off-screen');
    expect(error.retryable).toBe(false);
    expect(error.message).toContain(
      'tap on role=button name~"Pay" failed: found button "Pay" but it stayed off-screen after 1.0s (timeout 1.0s, 7 attempts)',
    );
    expect(error.message).toContain('Phase 0 cannot scroll elements into view');
    expect(error.message).toContain('Last check: Button "Pay" is outside its scrollable ancestor.');
    expect(error.details).toMatchObject({
      timedOut: true,
      timeoutMs: 1_000,
      scrollIntoView: 'unavailable in phase 0',
      match: { nodeId: 'pay' },
      lastError: { code: 'not-interactable', details: { reason: 'off-screen' } },
    });
    expect(fake.actions.length).toBeGreaterThan(3);
  });

  it('names the last failed check for other reasons', async () => {
    const fake = fakeSession({ outcomes: [obscured] });
    const run = track(act(fake.session, pay, { kind: 'tap' }, { timeoutMs: 500 }));
    await vi.advanceTimersByTimeAsync(500);
    const error = run.error();
    expect(error.reason).toBe('obscured');
    expect(error.message).toContain(
      'stayed covered by another element after 500ms (timeout 500ms, 6 attempts)',
    );
    expect(error.message).toContain('covered by banner "Cookies"');
  });

  it('says read-only rather than disabled', async () => {
    const readOnly = new PrismError({
      code: 'not-interactable',
      reason: 'disabled',
      message: 'textbox "Email" is read-only.',
      details: { readOnly: true },
    });
    const fake = fakeSession({ outcomes: [readOnly] });
    const run = track(act(fake.session, pay, { kind: 'type', text: 'a' }, { timeoutMs: 100 }));
    await vi.advanceTimersByTimeAsync(100);
    expect(run.error().message).toContain('stayed read-only');
  });

  it('raises element-not-found with nearest suggestions when nothing ever matches', async () => {
    const fake = fakeSession({
      roots: [
        screen(
          n('b', { role: 'button', name: 'Sign in', testId: 'com.shop:id/sign_in' }),
          n('t', { role: 'text', text: 'Welcome' }),
        ),
      ],
    });
    const login = by.role('button', { name: 'Log in' });
    const run = track(act(fake.session, login, { kind: 'tap' }, { timeoutMs: 1_000 }));
    await vi.advanceTimersByTimeAsync(1_000);
    const error = run.error();
    expect(error.code).toBe('element-not-found');
    expect(error.retryable).toBe(false);
    expect(error.message).toMatch(
      /^tap on role=button name~"Log in" failed: nothing matched role=button name~"Log in" after 1\.0s \(timeout 1\.0s, \d+ attempts\); the last search covered 3 nodes\. Closest: button "Sign in" \(score 0\.\d+\)\. Check the locator/,
    );
    expect(error.details).toMatchObject({ found: 0, timedOut: true, locator: login });
    const nearest = error.details['nearest'] as { nodeId: string }[];
    expect(nearest.map((c) => c.nodeId)).toEqual(['b']);
    expect(fake.actions).toHaveLength(0);
  });

  it('keeps going on stale errors and reports the last one', async () => {
    const fake = fakeSession({ outcomes: [staleNode] });
    const run = track(act(fake.session, pay, { kind: 'tap' }, { timeoutMs: 300 }));
    await vi.advanceTimersByTimeAsync(300);
    const error = run.error();
    expect(error.code).toBe('stale-node');
    expect(error.message).toContain('still failing after 300ms');
    expect(error.message).toContain('the last attempt ended with stale-node: Node pay changed.');
  });

  it('uses the configured default timeout, and a per-call timeout wins', async () => {
    expect(getAutoWaitDefaults().actionTimeoutMs).toBe(DEFAULT_ACTION_TIMEOUT_MS);
    const previous = setAutoWaitDefaults({ actionTimeoutMs: 200 });
    try {
      const fake = fakeSession({ outcomes: [obscured] });
      const run = track(act(fake.session, pay, { kind: 'tap' }));
      await vi.advanceTimersByTimeAsync(199);
      expect(run.done()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(run.error().details['timeoutMs']).toBe(200);

      const other = track(act(fake.session, pay, { kind: 'tap' }, { timeoutMs: 1_000 }));
      await vi.advanceTimersByTimeAsync(999);
      expect(other.done()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(other.done()).toBe(true);
    } finally {
      setAutoWaitDefaults(previous);
    }
    expect(getAutoWaitDefaults().actionTimeoutMs).toBe(DEFAULT_ACTION_TIMEOUT_MS);
  });

  it('rejects invalid timeouts', async () => {
    expect(() => setAutoWaitDefaults({ expectTimeoutMs: -1 })).toThrow('expectTimeoutMs must be');
    const fake = fakeSession();
    const error = await rejection(
      act(fake.session, pay, { kind: 'tap' }, { timeoutMs: Number.NaN }),
    );
    expect(error.code).toBe('invalid-request');
  });
});

describe('act: abort', () => {
  it('stops waiting when the signal aborts, with cancelled', async () => {
    const fake = fakeSession({ outcomes: [obscured] });
    const controller = new AbortController();
    const run = track(act(fake.session, pay, { kind: 'tap' }, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(100);
    expect(fake.actions).toHaveLength(3);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    const error = run.error();
    expect(error.code).toBe('cancelled');
    expect(error.message).toContain(
      'tap on role=button name~"Pay" was cancelled after 100ms (3 attempts)',
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.actions).toHaveLength(3);
  });

  it('does not start when the signal is already aborted', async () => {
    const fake = fakeSession();
    const error = await rejection(
      act(fake.session, pay, { kind: 'tap' }, { signal: AbortSignal.abort() }),
    );
    expect(error.code).toBe('cancelled');
    expect(fake.trees).toHaveLength(0);
  });

  it('passes the signal to the driver calls', async () => {
    const fake = fakeSession();
    const controller = new AbortController();
    await act(fake.session, pay, { kind: 'tap' }, { signal: controller.signal });
    expect(fake.trees[0]?.signal).toBe(controller.signal);
    expect(fake.actions[0]?.options?.['signal']).toBe(controller.signal);
  });
});

describe('act: typing', () => {
  it('types into the focused element once focus arrives, without checks or a tree', async () => {
    const fake = fakeSession({ outcomes: [noFocus, noFocus, 'ok'] });
    const run = track(
      act(fake.session, undefined, { kind: 'type', text: 'hello', mode: 'replace' }),
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(run.done()).toBe(true);
    expect(fake.trees).toHaveLength(0);
    expect(fake.actions).toHaveLength(3);
    expect(fake.actions[2]).toMatchObject({
      verb: 'type',
      target: undefined,
      text: 'hello',
      options: { mode: 'replace' },
    });
    expect(fake.actions[2]?.options?.['checks']).toBeUndefined();
  });

  it('says nothing had focus, with no nearest candidates, when focus never arrives', async () => {
    const fake = fakeSession({ outcomes: [noFocus] });
    const run = track(
      act(fake.session, undefined, { kind: 'type', text: 'hello' }, { timeoutMs: 1_000 }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const error = run.error();
    expect(error.code).toBe('element-not-found');
    expect(error.message).toContain(
      'type into the focused element failed: nothing had input focus after 1.0s (timeout 1.0s,',
    );
    expect(error.message).toContain('Tap the text field first');
    expect(error.details['focused']).toBe(null);
    expect(error.details['nearest']).toBeUndefined();
    expect(error.details['locator']).toBeUndefined();
    expect(fake.trees).toHaveLength(0);
  });

  it('types into a located field with checks, and marks a password field secret', async () => {
    const fake = fakeSession({
      roots: [screen(n('pw', { role: 'textbox', name: 'Password', password: true }))],
    });
    await act(fake.session, by.label('Password'), { kind: 'type', text: 'hunter22' });
    expect(fake.actions[0]).toMatchObject({
      verb: 'type',
      target: { node: { nodeId: 'pw' } },
      text: 'hunter22',
      options: { secret: true, checks: { visible: true } },
    });
  });

  it('masks secret text that a driver error repeats', async () => {
    const leak = new PrismError({
      code: 'internal',
      message: 'typeText("hunter22") threw NSException.',
      details: { args: ['hunter22'] },
    });
    const fake = fakeSession({ outcomes: [leak] });
    const run = track(
      act(fake.session, undefined, { kind: 'type', text: 'hunter22', secret: true }),
    );
    await vi.advanceTimersByTimeAsync(0);
    const error = run.error();
    expect(error.code).toBe('internal');
    expect(JSON.stringify(error.toJSON())).not.toContain('hunter22');
    expect(error.message).toContain('typeText("***")');
  });

  it('never quotes the typed text in its own timeout message', async () => {
    const fake = fakeSession({ roots: [screen()] });
    const run = track(
      act(
        fake.session,
        by.label('Email'),
        { kind: 'type', text: 'ada@example.com' },
        { timeoutMs: 100 },
      ),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(run.error().message).not.toContain('ada@example.com');
  });
});

describe('act: deadlines and stuck drivers', () => {
  it('gives each driver call the time left, at least 1 s; the agent adds the gesture itself', async () => {
    const fake = fakeSession();
    await act(fake.session, pay, { kind: 'longPress', durationMs: 900 }, { timeoutMs: 5_000 });
    expect(fake.trees[0]?.timeoutMs).toBe(5_000);
    expect(fake.actions[0]?.options?.['timeoutMs']).toBe(5_000);
    await act(fake.session, pay, { kind: 'tap' }, { timeoutMs: 200 });
    expect(fake.trees[1]?.timeoutMs).toBe(1_000);
    expect(fake.actions[1]?.options?.['timeoutMs']).toBe(1_000);
  });

  it('stops waiting for an action call that never answers: budget plus 2 s grace', async () => {
    const fake = fakeSession({ hang: ['tap'] });
    const run = track(act(fake.session, pay, { kind: 'tap' }, { timeoutMs: 1_000 }));
    await vi.advanceTimersByTimeAsync(2_999);
    expect(run.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = run.error();
    expect(error.code).toBe('timeout');
    expect(error.retryable).toBe(false);
    expect(error.message).toContain(
      'tap on role=button name~"Pay" failed: the driver did not answer tap() within 3.0s',
    );
    expect(fake.actions).toHaveLength(1);
  });

  it('budgets the action from the time left after a slow lookup', async () => {
    const fake = fakeSession({ hang: ['tap'], treeDelayMs: 4_000 });
    const start = Date.now();
    const run = track(act(fake.session, pay, { kind: 'tap' }, { timeoutMs: 5_000 }));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(fake.actions).toHaveLength(1);
    // 1 s left after the 4 s lookup: the action gets 1 s, not the 5 s left before the lookup.
    expect(fake.actions[0]?.options?.['timeoutMs']).toBe(1_000);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(run.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.error().code).toBe('timeout');
    expect(Date.now() - start).toBe(7_000); // lookup 4 s + budget 1 s + grace 2 s
    expect(run.error().message).toContain('did not answer tap() within 3.0s');
  });

  it('gives up on a long press after budget + gesture + grace', async () => {
    const fake = fakeSession({ hang: ['longPress'] });
    const run = track(
      act(fake.session, pay, { kind: 'longPress', durationMs: 900 }, { timeoutMs: 1_000 }),
    );
    await vi.advanceTimersByTimeAsync(3_899);
    expect(fake.actions[0]?.options?.['timeoutMs']).toBe(1_000);
    expect(run.done()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.error().code).toBe('timeout');
    expect(run.error().message).toContain('within 3.9s');
  });

  it('stops waiting for a lookup that never answers', async () => {
    const fake = fakeSession({ hang: ['tree'] });
    const run = track(act(fake.session, pay, { kind: 'tap' }, { timeoutMs: 1_000 }));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(run.error().code).toBe('timeout');
    expect(run.error().message).toContain('did not answer findElements()');
  });

  it('rejects with cancelled at once when aborted during a call that never answers', async () => {
    const fake = fakeSession({ hang: ['tap'] });
    const controller = new AbortController();
    const run = track(act(fake.session, pay, { kind: 'tap' }, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(100);
    expect(run.done()).toBe(false);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(run.error().code).toBe('cancelled');
    expect(run.error().message).toContain('was cancelled after 100ms (1 attempt)');
  });

  it('caps the nearest lookup and rejects with cancelled when aborted during it', async () => {
    const fake = fakeSession({ roots: [screen()], hangTreeFrom: 1 });
    const controller = new AbortController();
    const run = track(
      act(fake.session, pay, { kind: 'tap' }, { timeoutMs: 0, signal: controller.signal }),
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(fake.trees).toHaveLength(2);
    expect(fake.trees[1]?.timeoutMs).toBe(500);
    expect(run.done()).toBe(false);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(run.error().code).toBe('cancelled');
  });

  it('gives up on nearest candidates after their budget', async () => {
    const fake = fakeSession({ roots: [screen()], hangTreeFrom: 1 });
    const run = track(act(fake.session, pay, { kind: 'tap' }, { timeoutMs: 0 }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run.error().code).toBe('element-not-found');
    expect(run.error().details['nearest']).toBeUndefined();
  });
});

describe('act: nearest from the action', () => {
  const vanished = (details: Record<string, unknown> = {}) =>
    new PrismError({ code: 'element-not-found', message: 'Node pay is gone.', details });

  it('uses the driver candidates when the action itself answers element-not-found', async () => {
    const nearest = [
      {
        snapshotId: 'drv.s-9',
        nodeId: 'zz',
        role: 'button',
        name: 'Paid',
        testId: null,
        score: 0.8,
      },
    ];
    const fake = fakeSession({ outcomes: [vanished({ nearest })] });
    const run = track(act(fake.session, pay, { kind: 'tap' }, { timeoutMs: 100 }));
    await vi.advanceTimersByTimeAsync(100);
    const error = run.error();
    expect(error.code).toBe('element-not-found');
    expect(error.message).toContain('the element kept disappearing after 100ms');
    expect(error.message).toContain('Closest: button "Paid" (score 0.8)');
    expect(error.details['nearest']).toEqual(nearest);
    expect(fake.trees).toHaveLength(fake.actions.length);
  });

  it('ranks its own candidates, without snapshotIds, when the driver sent none', async () => {
    const fake = fakeSession({
      roots: [screen(payButton(), n('p2', { role: 'button', name: 'Pay later', visible: false }))],
      outcomes: [vanished()],
    });
    const loc = by.role('button', { name: 'Pay', exact: true });
    const run = track(act(fake.session, loc, { kind: 'tap' }, { timeoutMs: 100 }));
    await vi.advanceTimersByTimeAsync(100);
    const nearest = run.error().details['nearest'] as { nodeId: string; snapshotId?: string }[];
    expect(nearest.map((c) => c.nodeId)).toContain('pay');
    expect(nearest.every((c) => c.snapshotId === undefined)).toBe(true);
  });
});

describe('act: sessions and secrets', () => {
  it('calls driver methods on the session, so class-based sessions keep this', async () => {
    const inner = fakeSession().session;
    class ClassSession {
      readonly calls: string[] = [];
      readonly info = inner.info;
      readonly capabilities = inner.capabilities;
      tree(options?: TreeOptions): Promise<UiSnapshot> {
        return inner.tree(options);
      }
      tap(target: Target, options?: ActionOptions): Promise<ActionResult> {
        this.calls.push('tap');
        return inner.tap(target, options);
      }
      longPress(target: Target, options?: ActionOptions): Promise<ActionResult> {
        this.calls.push('longPress');
        return inner.tap(target, options);
      }
      type(
        target: Target | undefined,
        _text: string,
        options?: ActionOptions,
      ): Promise<ActionResult> {
        this.calls.push('type');
        return inner.tap(target ?? { point: { x: 0, y: 0 } }, options);
      }
      screenshot(): Promise<never> {
        return Promise.reject(new Error('not used'));
      }
      close(): Promise<void> {
        return Promise.resolve();
      }
    }
    const instance = new ClassSession();
    const session = instance as unknown as DriverSession;
    await act(session, pay, { kind: 'tap' });
    await act(session, pay, { kind: 'longPress' });
    await act(session, undefined, { kind: 'type', text: 'x' });
    expect(instance.calls).toEqual(['tap', 'longPress', 'type']);
  });

  it('masks a numeric secret without breaking numbers or keys', async () => {
    const leak = new PrismError({
      code: 'internal',
      message: 'PIN 10 rejected after 10 tries.',
      details: { tries: 10, input: '10', nested: { list: ['10', 10] } },
    });
    const fake = fakeSession({ outcomes: [leak] });
    const run = track(act(fake.session, undefined, { kind: 'type', text: '10', secret: true }));
    await vi.advanceTimersByTimeAsync(0);
    const error = run.error();
    expect(error.code).toBe('internal');
    expect(error.message).toContain('PIN *** rejected after *** tries.');
    expect(error.details).toMatchObject({
      tries: 10,
      input: '***',
      nested: { list: ['***', 10] },
    });
  });

  it('masks a one-character secret only inside strings', async () => {
    const leak = new PrismError({ code: 'internal', message: 'got a', details: { label: 'a' } });
    const fake = fakeSession({ outcomes: [leak] });
    const run = track(act(fake.session, undefined, { kind: 'type', text: 'a', secret: true }));
    await vi.advanceTimersByTimeAsync(0);
    const error = run.error();
    expect(error.code).toBe('internal');
    expect(error.details['label']).toBe('***');
    expect(Object.keys(error.details)).toContain('label');
  });

  it('keeps code, retryable and reason intact when the secret is part of them ("not")', async () => {
    const notVisible = new PrismError({
      code: 'not-interactable',
      reason: 'not-visible',
      message: 'field is not visible',
    });
    const notEditable = new PrismError({
      code: 'not-interactable',
      reason: 'not-editable',
      message: 'button is not a text field',
      details: { found: { name: 'not now' } },
    });
    const fake = fakeSession({
      roots: [screen(n('pw', { role: 'textbox', name: 'PIN', password: true }))],
      outcomes: [notVisible, notEditable],
    });
    const run = track(act(fake.session, by.label('PIN'), { kind: 'type', text: 'not' }));
    await vi.advanceTimersByTimeAsync(0);
    const error = run.error();
    // The first error was still recognised as retryable not-visible, so a second attempt ran.
    expect(fake.actions).toHaveLength(2);
    expect(error.code).toBe('not-interactable');
    expect(error.reason).toBe('not-editable');
    expect(error.retryable).toBe(false);
    expect(error.details['reason']).toBe('not-editable');
    expect(error.message).toContain('button is *** a text field');
    expect(error.details['found']).toEqual({ name: '*** now' });
  });

  it('masks errors that are not PrismErrors and drops their cause', async () => {
    const leak = new TypeError('cannot type hunter22', { cause: { text: 'hunter22' } });
    const fake = fakeSession({ outcomes: [leak] });
    const run = track(
      act(fake.session, undefined, { kind: 'type', text: 'hunter22', secret: true }),
    );
    await vi.advanceTimersByTimeAsync(0);
    const error = run.error() as unknown as Error;
    expect(error.name).toBe('TypeError');
    expect(error.message).toBe('cannot type ***');
    expect(error.cause).toBeUndefined();
    expect(String(error.stack)).not.toContain('hunter22');
  });

  it('drops the cause of a fail-fast error when a secret is involved', async () => {
    const leak = new PrismError({ code: 'internal', message: 'x', cause: new Error('hunter22') });
    const fake = fakeSession({ outcomes: [leak] });
    const run = track(
      act(fake.session, undefined, { kind: 'type', text: 'hunter22', secret: true }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(run.error().cause).toBeUndefined();
  });
});
