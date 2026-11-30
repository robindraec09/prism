import { describe, expect, it } from 'vitest';

import {
  PrismError,
  by,
  describeLocator,
  findInSnapshot,
  isHostResolvable,
  type ContextId,
  type FindResult,
  type Locator,
  type UiNode,
  type UiSnapshot,
} from '../index.js';

type NodeInit = Partial<Omit<UiNode, 'children'>> & { readonly id: string };

function n(init: NodeInit, children: UiNode[] = []): UiNode {
  return {
    role: 'generic',
    name: null,
    text: null,
    value: null,
    testId: null,
    nativeType: 'View',
    bounds: { x: 0, y: 0, width: 10, height: 10 },
    visible: true,
    onScreen: true,
    enabled: true,
    focused: false,
    selected: false,
    checked: null,
    scrollable: false,
    password: false,
    webContent: false,
    context: 'native',
    ...init,
    children,
  };
}

function snap(root: UiNode, platform = 'android', extra: Partial<UiSnapshot> = {}): UiSnapshot {
  let count = 0;
  const walk = (node: UiNode): void => {
    count++;
    node.children.forEach(walk);
  };
  walk(root);
  return {
    snapshotId: 'k7q2xm4p.s-1',
    capturedAt: '2026-11-30T10:00:00.000Z',
    platform,
    screen: { width: 400, height: 800, scale: 2, rotation: 0, orientation: 'portrait' },
    root,
    nodeCount: count,
    truncated: false,
    ...extra,
  };
}

const ids = (result: FindResult): string[] => result.matches.map((m) => m.node.id);
const find = (s: UiSnapshot, loc: Locator, opts?: Parameters<typeof findInSnapshot>[2]) =>
  ids(findInSnapshot(s, loc, opts));

function thrown(fn: () => unknown): PrismError {
  try {
    fn();
  } catch (error) {
    if (error instanceof PrismError) return error;
    throw error;
  }
  throw new Error('expected a PrismError');
}

/** Android sign-in screen. */
const android = snap(
  n({ id: 'n0', role: 'screen', nativeType: 'prism.Screen' }, [
    n({ id: 'n1', role: 'window', nativeType: 'prism.Window', name: 'Shop' }, [
      n({ id: 'n2', role: 'generic', nativeType: 'android.widget.FrameLayout' }, [
        n({ id: 'n3', role: 'heading', text: 'Welcome back', name: 'Welcome back' }),
        n({ id: 'n4', role: 'textbox', name: 'Email', testId: 'com.shop:id/email', value: '' }),
        n({
          id: 'n5',
          role: 'textbox',
          name: 'Password',
          testId: 'com.shop:id/password',
          password: true,
        }),
        n({
          id: 'n6',
          role: 'button',
          text: 'Sign in',
          name: 'Sign in',
          testId: 'com.shop:id/sign_in',
          nativeType: 'android.widget.Button',
        }),
        n({
          id: 'n7',
          role: 'button',
          name: 'Help',
          testId: 'com.shop:id/help',
          nativeType: 'android.widget.ImageButton',
        }),
        n({
          id: 'n8',
          role: 'text',
          text: 'Forgot\u00A0password?',
          name: 'Forgot password?',
          enabled: false,
        }),
        n({ id: 'n9', role: 'carousel', name: 'Offers' }),
      ]),
    ]),
  ]),
);

/** iOS: a button whose label is also exposed by an inner StaticText (protocol.md §12.3). */
const ios = snap(
  n({ id: 'n0', role: 'screen', nativeType: 'prism.Screen' }, [
    n({ id: 'n1', role: 'application', name: 'Shop' }, [
      n({ id: 'n2', role: 'window' }, [
        n({ id: 'n3', role: 'button', name: 'Sign in', text: 'Sign in', testId: 'signInButton' }, [
          n({
            id: 'n4',
            role: 'text',
            name: 'Sign in',
            text: 'Sign in',
            nativeType: 'XCUIElementTypeStaticText',
          }),
        ]),
        n({ id: 'n5', role: 'button', name: 'Sign in with Apple', text: 'Sign in with Apple' }),
        n({ id: 'n6', role: 'textbox', name: 'Search', testId: 'com.shop:id/search' }),
      ]),
    ]),
  ]),
  'ios',
);

describe('findInSnapshot: by.role', () => {
  it('matches the role', () => {
    expect(find(android, by.role('textbox'))).toEqual(['n4', 'n5']);
  });

  it('matches the accessible name: substring, case-insensitive, normalised', () => {
    expect(find(android, by.role('button', { name: 'SIGN IN' }))).toEqual(['n6']);
    expect(find(ios, by.role('button', { name: 'sign in' }))).toEqual(['n3', 'n5']);
    expect(find(android, by.role('text', { name: 'forgot password' }))).toEqual(['n8']);
  });

  it('matches exact names case-sensitively', () => {
    expect(find(ios, by.role('button', { name: 'Sign in', exact: true }))).toEqual(['n3']);
    expect(find(ios, by.role('button', { name: 'sign in', exact: true }))).toEqual([]);
  });

  it('matches regex names', () => {
    expect(find(ios, by.role('button', { name: /^sign in$/i }))).toEqual(['n3']);
  });

  it('does not use text for the name', () => {
    expect(find(android, by.role('heading', { name: 'Welcome' }))).toEqual(['n3']);
    const s = snap(
      n({ id: 'r', role: 'document', context: 'web:T' }, [
        n({ id: 'b', role: 'button', text: 'Go', context: 'web:T' }),
      ]),
      'web',
    );
    expect(find(s, by.role('button', { name: 'Go' }))).toEqual([]);
  });

  it('treats unknown roles from newer peers as generic (protocol.md §2.3 rule 2)', () => {
    expect(find(android, by.role('generic', { name: 'Offers' }))).toEqual(['n9']);
  });

  it('does not apply the innermost rule', () => {
    const s = snap(
      n({ id: 'g1', role: 'group', name: 'Outer' }, [
        n({ id: 'g2', role: 'group', name: 'Outer inner' }),
      ]),
    );
    expect(find(s, by.role('group', { name: 'outer' }))).toEqual(['g1', 'g2']);
  });
});

describe('findInSnapshot: by.text', () => {
  it('matches node text', () => {
    expect(find(android, by.text('welcome'))).toEqual(['n3']);
  });

  it('normalises NBSP in node text', () => {
    expect(find(android, by.text('Forgot password?', { exact: true }))).toEqual(['n8']);
  });

  it('keeps only the innermost match (protocol.md §3.3 step 4)', () => {
    expect(find(ios, by.text('Sign in', { exact: true }))).toEqual(['n4']);
    expect(find(ios, by.text('sign in'))).toEqual(['n4', 'n5']);
  });

  it('falls back to the accessible name only when no text matches', () => {
    expect(find(android, by.text('Help'))).toEqual(['n7']);
    // "Sign in" matches text somewhere, so names are not consulted.
    const s = snap(
      n({ id: 'r' }, [
        n({ id: 'a', role: 'button', name: 'Sign in' }),
        n({ id: 'b', role: 'text', text: 'Sign in' }),
      ]),
    );
    expect(find(s, by.text('Sign in'))).toEqual(['b']);
  });

  it('decides the fallback before filtering (protocol.md §3.3 order)', () => {
    const s = snap(
      n({ id: 'r' }, [
        n({ id: 'hidden', role: 'text', text: 'OK', visible: false, onScreen: false }),
        n({ id: 'btn', role: 'button', name: 'OK' }),
      ]),
    );
    expect(find(s, by.text('OK', { filter: { visible: true } }))).toEqual([]);
  });

  it('applies the innermost rule after the filter', () => {
    const s = snap(
      n({ id: 'btn', role: 'button', text: 'Save' }, [
        n({ id: 'inner', role: 'text', text: 'Save', visible: false }),
      ]),
    );
    expect(find(s, by.text('Save'))).toEqual(['inner']);
    expect(find(s, by.text('Save', { filter: { visible: true } }))).toEqual(['btn']);
  });

  it('applies nth after the innermost rule', () => {
    expect(find(ios, by.text('sign in', { nth: 0 }))).toEqual(['n4']);
    expect(find(ios, by.text('sign in', { nth: -1 }))).toEqual(['n5']);
  });

  it('matches regexes', () => {
    expect(find(ios, by.text(/with apple$/i))).toEqual(['n5']);
  });
});

describe('findInSnapshot: by.label', () => {
  it('matches the accessible name only', () => {
    expect(find(android, by.label('Email'))).toEqual(['n4']);
    expect(find(android, by.label('pass'))).toEqual(['n5', 'n8']);
  });

  it('keeps only the innermost match', () => {
    expect(find(ios, by.label('Sign in', { exact: true }))).toEqual(['n4']);
  });
});

describe('findInSnapshot: by.testId', () => {
  it('matches the full id', () => {
    expect(find(android, by.testId('com.shop:id/sign_in'))).toEqual(['n6']);
    expect(find(ios, by.testId('signInButton'))).toEqual(['n3']);
  });

  it('on Android, also matches the part after ":id/"', () => {
    expect(find(android, by.testId('sign_in'))).toEqual(['n6']);
    expect(find(android, by.testId('id/sign_in'))).toEqual([]);
    expect(find(android, by.testId('sign'))).toEqual([]);
  });

  it('is case-sensitive', () => {
    expect(find(android, by.testId('Sign_In'))).toEqual([]);
  });

  it('applies the ":id/" rule only on Android', () => {
    expect(find(ios, by.testId('search'))).toEqual([]);
    expect(find(ios, by.testId('com.shop:id/search'))).toEqual(['n6']);
  });

  it('does not apply the ":id/" rule to web contexts in an Android snapshot', () => {
    const s = snap(
      n({ id: 'r', role: 'document', context: 'web:T' }, [
        n({ id: 'x', testId: 'a:id/b', context: 'web:T' }),
      ]),
      'android',
    );
    expect(find(s, by.testId('b'))).toEqual([]);
  });
});

describe('findInSnapshot: filter and nth', () => {
  it('filters on enabled, visible and onScreen, true or false', () => {
    const s = snap(
      n({ id: 'r' }, [
        n({ id: 'a', role: 'button', enabled: false }),
        n({ id: 'b', role: 'button', onScreen: false }),
        n({ id: 'c', role: 'button', visible: false, onScreen: false }),
        n({ id: 'd', role: 'button' }),
      ]),
    );
    expect(find(s, by.role('button', { filter: { enabled: true } }))).toEqual(['b', 'c', 'd']);
    expect(find(s, by.role('button', { filter: { enabled: false } }))).toEqual(['a']);
    expect(find(s, by.role('button', { filter: { onScreen: true } }))).toEqual(['a', 'd']);
    expect(find(s, by.role('button', { filter: { visible: false } }))).toEqual(['c']);
    expect(
      find(s, by.role('button', { filter: { visible: true, enabled: true, onScreen: true } })),
    ).toEqual(['d']);
  });

  it('picks with nth, negative from the end, out of range gives no match', () => {
    expect(find(android, by.role('button', { nth: 0 }))).toEqual(['n6']);
    expect(find(android, by.role('button', { nth: 1 }))).toEqual(['n7']);
    expect(find(android, by.role('button', { nth: -1 }))).toEqual(['n7']);
    expect(find(android, by.role('button', { nth: -2 }))).toEqual(['n6']);
    const out = findInSnapshot(android, by.role('button', { nth: 2 }));
    expect(out.total).toBe(0);
    expect(find(android, by.role('button', { nth: -3 }))).toEqual([]);
  });
});

describe('findInSnapshot: webContent and contexts', () => {
  const hybrid = snap(
    n({ id: 'n0', role: 'screen' }, [
      n({ id: 'n1', role: 'text', text: 'Checkout' }),
      n({ id: 'n2', role: 'webview' }, [
        n({ id: 'n3', role: 'button', text: 'Checkout', webContent: true }, [
          n({ id: 'n4', role: 'text', text: 'Checkout', webContent: true }),
        ]),
      ]),
    ]),
  );

  it('skips native webContent nodes unless includeWebContent (protocol.md §2.8)', () => {
    expect(find(hybrid, by.text('Checkout'))).toEqual(['n1']);
    expect(find(hybrid, by.text('Checkout', { includeWebContent: true }))).toEqual(['n1', 'n4']);
    expect(findInSnapshot(hybrid, by.text('x')).searched).toBe(3);
    expect(findInSnapshot(hybrid, by.text('x', { includeWebContent: true })).searched).toBe(5);
  });

  it('passes includeWebContent down to operands', () => {
    expect(
      find(hybrid, {
        kind: 'and',
        of: [by.role('button'), by.text('Checkout')],
        includeWebContent: true,
      }),
    ).toEqual(['n3']);
  });

  const page = snap(
    n({ id: 'd', role: 'document', context: 'web:T' }, [
      n({ id: 'a', role: 'button', name: 'Pay', context: 'web:T' }),
      n({ id: 'f', role: 'generic', nativeType: 'iframe', context: 'web:T' }, [
        n({ id: 'fd', role: 'document', context: 'web:T/frame-1' }, [
          n({ id: 'b', role: 'button', name: 'Pay', context: 'web:T/frame-1' }),
        ]),
      ]),
    ]),
    'web',
  );

  it('searches the page and its frames by default', () => {
    expect(find(page, by.role('button', { name: 'Pay' }))).toEqual(['a', 'b']);
  });

  it('searches one context when asked', () => {
    expect(find(page, by.role('button'), { context: 'web:T/frame-1' })).toEqual(['b']);
    expect(find(page, by.role('button'), { context: 'web:T' })).toEqual(['a']);
    expect(find(page, by.role('button'), { context: 'native' as ContextId })).toEqual([]);
  });

  it('picks the platform branch from the context', () => {
    const loc = by.platform({ web: by.role('button', { name: 'Pay' }), android: by.testId('pay') });
    expect(find(page, loc)).toEqual(['a', 'b']);
    expect(find(android, by.platform({ web: by.css('x'), android: by.testId('sign_in') }))).toEqual(
      ['n6'],
    );
    expect(
      find(ios, by.platform({ android: by.testId('x'), default: by.testId('signInButton') })),
    ).toEqual(['n3']);
  });

  it('applies options of the platform node', () => {
    expect(find(android, by.platform({ default: by.role('button') }, { nth: -1 }))).toEqual(['n7']);
  });

  it('fails when the platform locator has no branch for the context', () => {
    const err = thrown(() => findInSnapshot(ios, by.platform({ android: by.testId('sign_in') })));
    expect(err.code).toBe('unsupported');
    expect(err.message).toMatch(/no "ios" branch/);
  });
});

describe('findInSnapshot: and, or, within', () => {
  it('and intersects, in document order', () => {
    expect(find(android, { kind: 'and', of: [by.role('button'), by.testId('help')] })).toEqual([
      'n7',
    ]);
    expect(find(android, { kind: 'and', of: [by.role('textbox'), by.role('button')] })).toEqual([]);
  });

  it('and applies the innermost rule to the intersection, so role + text finds the button', () => {
    const loc: Locator = {
      kind: 'and',
      of: [by.role('button'), by.text('Sign in', { exact: true })],
    };
    expect(find(ios, loc)).toEqual(['n3']);
    // Same result whatever the operand order.
    expect(
      find(ios, { kind: 'and', of: [by.text('Sign in', { exact: true }), by.role('button')] }),
    ).toEqual(['n3']);
  });

  it('and still drops outer matches when an inner node matches every operand', () => {
    const s = snap(
      n({ id: 'outer', role: 'group', text: 'Pay now' }, [
        n({ id: 'inner', role: 'group', text: 'Pay now' }),
      ]),
    );
    expect(find(s, { kind: 'and', of: [by.role('group'), by.text('Pay')] })).toEqual(['inner']);
  });

  it('and does not defer the innermost rule of an operand with nth', () => {
    const loc: Locator = {
      kind: 'and',
      of: [by.role('button'), by.text('Sign in', { exact: true, nth: 0 })],
    };
    expect(find(ios, loc)).toEqual([]);
  });

  it('and applies its own filter and nth', () => {
    expect(find(ios, { kind: 'and', of: [by.role('button'), by.text('sign')], nth: 1 })).toEqual([
      'n5',
    ]);
  });

  it('or unites without duplicates, in document order', () => {
    expect(
      find(android, { kind: 'or', of: [by.testId('help'), by.testId('email'), by.role('button')] }),
    ).toEqual(['n4', 'n6', 'n7']);
    expect(
      find(android, { kind: 'or', of: [by.testId('help'), by.testId('email')], nth: 0 }),
    ).toEqual(['n4']);
  });

  const list = snap(
    n({ id: 'r' }, [
      n({ id: 'dlg', role: 'dialog' }, [
        n({ id: 'ok1', role: 'button', name: 'OK' }),
        n({ id: 'nested', role: 'dialog' }, [n({ id: 'ok2', role: 'button', name: 'OK' })]),
      ]),
      n({ id: 'ok3', role: 'button', name: 'OK' }),
      n({ id: 'label', role: 'text', text: 'OK' }),
    ]),
  );

  it('within keeps target matches inside any scope match, without duplicates', () => {
    expect(
      find(list, { kind: 'within', scope: by.role('dialog'), target: by.role('button') }),
    ).toEqual(['ok1', 'ok2']);
  });

  it('within excludes the scope node itself', () => {
    expect(
      find(list, { kind: 'within', scope: by.role('dialog'), target: by.role('dialog') }),
    ).toEqual(['nested']);
  });

  it('within decides the text fallback inside the scope', () => {
    // A text node "OK" exists outside the dialog; inside, only names say "OK".
    expect(find(list, { kind: 'within', scope: by.role('dialog'), target: by.text('OK') })).toEqual(
      ['ok1', 'ok2'],
    );
  });

  it('within uses the scope after its own nth', () => {
    expect(
      find(list, {
        kind: 'within',
        scope: by.role('dialog', { nth: -1 }),
        target: by.role('button'),
      }),
    ).toEqual(['ok2']);
  });
});

describe('findInSnapshot: locators the host does not resolve', () => {
  const page = snap(n({ id: 'd', role: 'document', context: 'web:T' }), 'web');

  it('rejects css on a web snapshot and points at the driver', () => {
    const err = thrown(() => findInSnapshot(page, by.css('button.primary')));
    expect(err.code).toBe('unsupported');
    expect(err.message).toMatch(/css="button.primary" is evaluated by the browser.*find\(\)/);
  });

  it('rejects css in a native context and suggests a platform override', () => {
    const err = thrown(() =>
      findInSnapshot(android, { kind: 'within', scope: by.role('dialog'), target: by.css('a') }),
    );
    expect(err.code).toBe('unsupported');
    expect(err.message).toMatch(/only works in web contexts.*by\.platform/);
  });

  it('rejects native XPath (not in v0) and native queries', () => {
    expect(thrown(() => findInSnapshot(android, { kind: 'xpath', expr: '//a' })).message).toMatch(
      /XPath on native trees is not implemented yet/,
    );
    expect(
      thrown(() =>
        findInSnapshot(ios, { kind: 'native', engine: 'nspredicate', query: "label == 'OK'" }),
      ).message,
    ).toMatch(/only the on-device agent/);
  });

  it('accepts css when a platform override sends it elsewhere', () => {
    expect(find(android, by.platform({ web: by.css('a'), default: by.testId('help') }))).toEqual([
      'n7',
    ]);
  });

  it('isHostResolvable looks at every depth', () => {
    expect(isHostResolvable(by.text('a'))).toBe(true);
    expect(isHostResolvable({ kind: 'or', of: [by.text('a'), by.css('a')] })).toBe(false);
    expect(
      isHostResolvable({
        kind: 'within',
        scope: by.role('list'),
        target: { kind: 'xpath', expr: '//a' },
      }),
    ).toBe(false);
  });
});

describe('findInSnapshot: result shape', () => {
  it('returns protocol FindResult fields', () => {
    const result = findInSnapshot(android, by.testId('sign_in'), { ancestors: true });
    expect(result.snapshotId).toBe('k7q2xm4p.s-1');
    expect(result.total).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.searched).toBe(10);
    const [match] = result.matches;
    expect(match?.path).toEqual([0, 0, 3]);
    expect(match?.siblingCount).toBe(7);
    expect(match?.node.childCount).toBe(0);
    expect(match?.node).not.toHaveProperty('children');
    expect(match?.ancestors).toEqual([
      { role: 'screen', nativeType: 'prism.Screen', testId: null, name: null, index: 0 },
      { role: 'window', nativeType: 'prism.Window', testId: null, name: 'Shop', index: 0 },
      {
        role: 'generic',
        nativeType: 'android.widget.FrameLayout',
        testId: null,
        name: null,
        index: 0,
      },
    ]);
  });

  it('omits ancestors unless asked', () => {
    expect(findInSnapshot(android, by.testId('sign_in')).matches[0]).not.toHaveProperty(
      'ancestors',
    );
  });

  it('gives the root an empty path', () => {
    const [m] = findInSnapshot(android, by.role('screen')).matches;
    expect(m?.path).toEqual([]);
    expect(m?.siblingCount).toBe(1);
    expect(m?.node.childCount).toBe(1);
  });

  it('caps matches at max but counts them all', () => {
    const result = findInSnapshot(android, by.role('textbox'), { max: 1 });
    expect(ids(result)).toEqual(['n4']);
    expect(result.total).toBe(2);
    expect(findInSnapshot(android, by.role('generic'), {}).matches.length).toBeLessThanOrEqual(20);
  });

  it('rejects a bad max', () => {
    expect(thrown(() => findInSnapshot(android, by.role('button'), { max: 0 })).code).toBe(
      'invalid-request',
    );
    expect(() => findInSnapshot(android, by.role('button'), { max: 1.5 })).toThrow(
      /positive integer/,
    );
  });

  it('copies truncated and idle from the snapshot', () => {
    const s = snap(n({ id: 'r' }), 'android', {
      truncated: true,
      idle: { settled: true, waitedMs: 12 },
    });
    const result = findInSnapshot(s, by.role('generic'));
    expect(result.truncated).toBe(true);
    expect(result.idle).toEqual({ settled: true, waitedMs: 12 });
  });

  it('searches below scope only', () => {
    const scope = { snapshotId: 'k7q2xm4p.s-1', nodeId: 'n2' };
    expect(
      find(ios, by.role('button'), { scope: { snapshotId: ios.snapshotId, nodeId: 'n3' } }),
    ).toEqual([]);
    expect(
      find(ios, by.role('text'), { scope: { snapshotId: ios.snapshotId, nodeId: 'n3' } }),
    ).toEqual(['n4']);
    expect(find(android, by.role('window'), { scope })).toEqual([]);
  });

  it('rejects a scope from another snapshot or a missing node', () => {
    expect(
      thrown(() =>
        findInSnapshot(android, by.role('button'), {
          scope: { snapshotId: 'x.s-9', nodeId: 'n2' },
        }),
      ).code,
    ).toBe('stale-snapshot');
    expect(
      thrown(() =>
        findInSnapshot(android, by.role('button'), {
          scope: { snapshotId: android.snapshotId, nodeId: 'zz' },
        }),
      ).code,
    ).toBe('stale-node');
  });

  it('propagates invalid regexes as invalid-request', () => {
    expect(
      thrown(() => findInSnapshot(android, { kind: 'text', regex: { source: '[' } })).code,
    ).toBe('invalid-request');
  });
});

describe('findInSnapshot: includeWebContent per leaf (L6)', () => {
  const s = snap(
    n({ id: 'r', role: 'screen' }, [
      n({ id: 'nat', role: 'button', name: 'Pay' }),
      n({ id: 'wv', role: 'webview' }, [
        n({ id: 'wb', role: 'button', name: 'Pay', webContent: true }, [
          n({ id: 'wt', role: 'text', text: 'Pay', webContent: true }),
        ]),
      ]),
    ]),
  );
  const webButton = by.role('button', { includeWebContent: true });

  it('keeps an operand flag under and', () => {
    expect(
      find(s, { kind: 'and', of: [webButton, by.label('Pay', { includeWebContent: true })] }),
    ).toEqual(['nat', 'wb']);
    // Only one operand opts in: the other one still drops webContent nodes.
    expect(find(s, { kind: 'and', of: [webButton, by.label('Pay')] })).toEqual(['nat']);
  });

  it('keeps an operand flag under or', () => {
    expect(
      find(s, { kind: 'or', of: [by.role('button'), by.text('Pay', { includeWebContent: true })] }),
    ).toEqual(['nat', 'wt']);
  });

  it('keeps a target flag under within', () => {
    expect(find(s, { kind: 'within', scope: by.role('webview'), target: webButton })).toEqual([
      'wb',
    ]);
    expect(
      find(s, { kind: 'within', scope: by.role('webview'), target: by.role('button') }),
    ).toEqual([]);
  });

  it('keeps a branch flag under the platform wrapper (L5)', () => {
    expect(find(s, by.platform({ default: webButton }, { nth: -1 }))).toEqual(['wb']);
    expect(find(s, by.platform({ default: by.role('button') }, { nth: -1 }))).toEqual(['nat']);
  });

  it('counts webContent nodes in searched when any leaf opts in', () => {
    expect(findInSnapshot(s, { kind: 'and', of: [by.role('button'), webButton] }).searched).toBe(5);
    expect(
      findInSnapshot(s, { kind: 'and', of: [by.role('button'), by.role('button')] }).searched,
    ).toBe(3);
  });
});

describe('findInSnapshot: innermost rule across combinators (L3)', () => {
  const exact = (t: string) => by.text(t, { exact: true });

  it('defers through a nested or', () => {
    expect(
      find(ios, {
        kind: 'and',
        of: [by.role('button'), { kind: 'or', of: [exact('Sign in'), exact('Anmelden')] }],
      }),
    ).toEqual(['n3']);
  });

  it('defers through a nested and', () => {
    expect(
      find(ios, {
        kind: 'and',
        of: [by.role('button'), { kind: 'and', of: [exact('Sign in'), by.label('Sign')] }],
      }),
    ).toEqual(['n3']);
  });

  it('defers through the target of a nested within', () => {
    expect(
      find(ios, {
        kind: 'and',
        of: [
          by.role('button'),
          { kind: 'within', scope: by.role('window'), target: exact('Sign in') },
        ],
      }),
    ).toEqual(['n3']);
  });

  it('defers through the platform wrapper', () => {
    const wrapped = by.platform({ default: exact('Sign in') }, { filter: { visible: true } });
    expect(find(ios, { kind: 'and', of: [by.role('button'), wrapped] })).toEqual(['n3']);
  });

  it('text operands do not apply the rule on their own', () => {
    const s = snap(
      n({ id: 'row', role: 'listitem', text: 'Pay now' }, [
        n({ id: 'word', role: 'text', text: 'Pay' }),
      ]),
    );
    // On its own, by.text('Pay') keeps only the inner node; inside and, the
    // row matches both operands and has no descendant that does.
    expect(find(s, by.text('Pay'))).toEqual(['word']);
    expect(find(s, { kind: 'and', of: [by.text('Pay'), by.text('now')] })).toEqual(['row']);
    expect(find(s, { kind: 'and', of: [by.text('Pay', { nth: 0 }), by.text('now')] })).toEqual([]);
  });

  it('a top-level or keeps matches of non-text operands', () => {
    // The button comes from testId, so it survives even though its
    // StaticText matched the text operand.
    expect(find(ios, { kind: 'or', of: [exact('Sign in'), by.testId('signInButton')] })).toEqual([
      'n3',
      'n4',
    ]);
    const s = snap(
      n({ id: 'dlg', role: 'dialog', text: 'Error' }, [
        n({ id: 'msg', role: 'text', text: 'Error' }),
      ]),
    );
    expect(find(s, { kind: 'or', of: [by.role('dialog'), by.text('Error')] })).toEqual([
      'dlg',
      'msg',
    ]);
  });

  it('keeps or provenance through the platform wrapper, within and a nested or', () => {
    const signIn = { kind: 'or', of: [exact('Sign in'), by.testId('signInButton')] } as const;
    // by.platform with options wraps the branch in a one-operand and (L5).
    expect(find(ios, by.platform({ default: signIn }, { filter: { visible: true } }))).toEqual([
      'n3',
      'n4',
    ]);
    expect(find(ios, { kind: 'within', scope: by.role('application'), target: signIn })).toEqual([
      'n3',
      'n4',
    ]);
    // A nested or behaves as the flat or.
    const nested = {
      kind: 'or',
      of: [by.label('Sign in', { exact: true }), signIn],
    } as const;
    const flat = {
      kind: 'or',
      of: [by.label('Sign in', { exact: true }), exact('Sign in'), by.testId('signInButton')],
    } as const;
    expect(find(ios, nested)).toEqual(find(ios, flat));
    expect(find(ios, nested)).toEqual(['n3', 'n4']);
  });

  it('a top-level or still applies the rule among text-derived matches', () => {
    // Both texts match the button and its StaticText: only the inner one stays.
    expect(
      find(ios, { kind: 'or', of: [exact('Sign in'), by.label('Sign in', { exact: true })] }),
    ).toEqual(['n4']);
    // A text-derived outer node is dropped for a text-derived descendant from another operand.
    const s = snap(
      n({ id: 'row', role: 'listitem', text: 'Pay now' }, [
        n({ id: 'w', role: 'text', text: 'Pay' }),
      ]),
    );
    expect(find(s, { kind: 'or', of: [by.text('now'), by.text('Pay', { exact: true })] })).toEqual([
      'w',
    ]);
  });

  it('a within scope applies the rule on its own', () => {
    const s = snap(
      n({ id: 'card', role: 'group', text: 'Cart' }, [
        n({ id: 'title', role: 'text', text: 'Cart' }),
        n({ id: 'x', role: 'button', name: 'Remove' }),
      ]),
    );
    // The scope resolves to the innermost "Cart" (the title), which has no descendants.
    expect(find(s, { kind: 'within', scope: by.text('Cart'), target: by.role('button') })).toEqual(
      [],
    );
    expect(find(s, { kind: 'within', scope: by.role('group'), target: by.text('Remove') })).toEqual(
      ['x'],
    );
  });
});

describe('findInSnapshot: text→name fallback inside and (L2)', () => {
  const s = snap(
    n({ id: 'r' }, [
      n({ id: 'h', role: 'heading', text: 'Unsaved changes', name: 'Unsaved changes' }),
      n({ id: 'save', role: 'button', name: 'Save', nativeType: 'android.widget.ImageButton' }),
    ]),
  );

  it('decides the fallback among the nodes the other operands matched', () => {
    expect(find(s, { kind: 'and', of: [by.role('button'), by.text('Save')] })).toEqual(['save']);
    expect(find(s, { kind: 'and', of: [by.text('Save'), by.role('button')] })).toEqual(['save']);
  });

  it('alone, by.text still prefers any text match', () => {
    expect(find(s, by.text('Save'))).toEqual(['h']);
  });
});

describe('findInSnapshot: more edge cases', () => {
  it('gives no match for nth below -length', () => {
    expect(find(android, by.role('button', { nth: -10 }))).toEqual([]);
    expect(find(android, by.role('button', { nth: 10 }))).toEqual([]);
  });

  it('host-only: a non-ASCII regex with flag i folds case (outside the portable subset)', () => {
    const s = snap(n({ id: 'r' }, [n({ id: 't', role: 'text', text: 'Été à Zürich' })]));
    expect(find(s, by.text(/ÉTÉ À ZÜRICH/i))).toEqual(['t']);
    expect(find(s, by.text(/ÉTÉ/))).toEqual([]);
  });
});

describe('describeLocator', () => {
  it.each<[Locator, string]>([
    [by.role('button', { name: 'Log in' }), 'role=button name~"Log in"'],
    [by.role('button'), 'role=button'],
    [by.text('OK', { exact: true, nth: 0 }), 'text="OK" [nth=0]'],
    [by.label(/e-?mail/i), 'label~/e-?mail/i'],
    [
      by.testId('sign_in', { filter: { visible: true, enabled: false } }),
      'testId="sign_in" [visible, !enabled]',
    ],
    [
      { kind: 'css', selector: 'a.back', includeWebContent: true },
      'css="a.back" [includeWebContent]',
    ],
    [{ kind: 'xpath', expr: '//a' }, 'xpath="//a"'],
    [
      { kind: 'native', engine: 'uiautomator', query: 'new UiSelector()' },
      'native(uiautomator)="new UiSelector()"',
    ],
    [{ kind: 'and', of: [by.role('button'), by.text('Save')] }, '(role=button & text~"Save")'],
    [{ kind: 'or', of: [by.text('OK'), by.text('Continue')] }, '(text~"OK" | text~"Continue")'],
    [
      { kind: 'within', scope: by.role('dialog'), target: by.text('OK') },
      'text~"OK" within role=dialog',
    ],
    [
      by.platform({ web: by.css('a'), default: by.text('Back') }),
      'platform{web: css="a", default: text~"Back"}',
    ],
  ])('%j → %s', (loc, expected) => {
    expect(describeLocator(loc)).toBe(expected);
  });
});
