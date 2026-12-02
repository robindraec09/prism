import { describe, expect, it } from 'vitest';

import {
  PrismError,
  by,
  nearestCandidates,
  type UiNode,
  type UiSnapshot,
  type Locator,
  type WithinLocator,
} from '../index.js';
import { n, screen } from './fake-session.test-helper.js';
import { backoffAfter, shouldRetry } from './retry.js';

function snap(root: UiNode, platform: 'android' | 'web' = 'android'): UiSnapshot {
  return {
    snapshotId: 's-1',
    capturedAt: '2026-12-03T10:00:00.000Z',
    platform,
    screen: { width: 1, height: 1, scale: 1, rotation: 0, orientation: 'portrait' },
    root,
    nodeCount: 1,
    truncated: false,
  };
}

const root = screen(
  n('b1', { role: 'button', name: 'Sign in', testId: 'com.shop:id/sign_in' }),
  n('b2', { role: 'button', name: 'Sign up' }),
  n('t1', { role: 'text', text: 'Log in to continue' }),
  n('x', { role: 'text', text: 'Unrelated' }),
);

describe('nearestCandidates', () => {
  it('ranks by similarity of name, text and test ID, best first; a wrong role costs score', () => {
    const out = nearestCandidates(snap(root), by.role('button', { name: 'Log in' }));
    // b1 "Sign in" (edit distance, right role) beats t1 "Log in to continue" (contains it, wrong role).
    expect(out.map((c) => c.nodeId)).toEqual(['b1', 't1']);
    expect(out[0]?.score).toBeGreaterThan(out[1]?.score ?? 1);
    expect(out[0]).toMatchObject({
      snapshotId: 's-1',
      role: 'button',
      name: 'Sign in',
      testId: 'com.shop:id/sign_in',
    });
    expect(out[0]?.score).toBeGreaterThanOrEqual(0.5);
  });

  it('scores containment and ignores roles for text locators', () => {
    const out = nearestCandidates(snap(root), by.text('Log in', { exact: true }));
    expect(out.map((c) => c.nodeId)).toEqual(['t1', 'b1']);
  });

  it('matches test IDs without the Android package prefix', () => {
    const out = nearestCandidates(snap(root), by.testId('sign_in_button'));
    expect(out[0]?.nodeId).toBe('b1');
  });

  it('gives nothing for regex-only locators or unrelated trees', () => {
    expect(nearestCandidates(snap(root), by.text(/^Order #\d+$/))).toEqual([]);
    expect(
      nearestCandidates(snap(screen(n('z', { role: 'text', text: 'Zebra' }))), by.text('Checkout')),
    ).toEqual([]);
  });

  it('picks the platform branch of the snapshot', () => {
    const loc = by.platform({ web: by.text('Unrelated'), android: by.text('Sign in') });
    expect(nearestCandidates(snap(root), loc)[0]?.nodeId).toBe('b1');
  });

  it('ranks only inside the scope of a within locator', () => {
    const tree = screen(
      n('b1', { role: 'button', name: 'Log in' }),
      n('d', { role: 'dialog', name: 'Login' }, [n('b3', { role: 'button', name: 'Log on now' })]),
    );
    const login = by.role('button', { name: 'Log on' });
    const inDialog: WithinLocator<Locator> = {
      kind: 'within',
      scope: by.role('dialog'),
      target: login,
    };
    expect(
      nearestCandidates(snap(tree), login)
        .map((c) => c.nodeId)
        .sort(),
    ).toEqual(['b1', 'b3']);
    expect(nearestCandidates(snap(tree), inDialog).map((c) => c.nodeId)).toEqual(['b3']);
    const inSheet: WithinLocator<Locator> = {
      kind: 'within',
      scope: by.role('alert'),
      target: login,
    };
    expect(nearestCandidates(snap(tree), inSheet)).toEqual([]);
  });

  it('includes the snapshotId of the snapshot the caller passed', () => {
    expect(nearestCandidates(snap(root), by.text('Sign in'))[0]?.snapshotId).toBe('s-1');
  });
});

describe('retry rules', () => {
  it('follows the back-off schedule', () => {
    expect([1, 2, 3, 4, 5, 6, 20].map(backoffAfter)).toEqual([0, 50, 100, 250, 500, 500, 500]);
  });

  it.each([
    ['element-not-found', undefined, true],
    ['stale-node', undefined, true],
    ['stale-snapshot', undefined, true],
    ['context-not-found', undefined, true],
    ['busy', undefined, true],
    ['not-interactable', 'obscured', true],
    ['not-interactable', 'off-screen', true],
    ['not-interactable', 'not-editable', false],
    ['not-interactable', 'outside-within', false],
    ['not-interactable', 'keyboard-unavailable', false],
    ['agent-crashed', undefined, false],
    ['ambiguous', undefined, false],
    ['unsupported', undefined, false],
    ['cancelled', undefined, false],
    ['navigation-failed', undefined, false],
  ] as const)('%s (%s) → retry %s', (code, reason, retry) => {
    const error = new PrismError({
      code,
      message: 'x',
      ...(reason === undefined ? {} : { reason }),
    });
    expect(shouldRetry(error, 0)).toBe(retry);
  });

  it('retries a retryable timeout once and an action timeout never', () => {
    const stateless = new PrismError({ code: 'timeout', message: 'x', cmd: 'tree.get' });
    expect(shouldRetry(stateless, 1)).toBe(true);
    expect(shouldRetry(stateless, 2)).toBe(false);
    expect(
      shouldRetry(new PrismError({ code: 'timeout', message: 'x', cmd: 'action.tap' }), 1),
    ).toBe(false);
  });
});
