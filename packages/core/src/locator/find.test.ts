import { describe, expect, it } from 'vitest';

import {
  PrismError,
  by,
  findElements,
  type DriverSession,
  type FindOptions,
  type FindResult,
  type Platform,
  type ResolvedLocator,
  type TreeOptions,
  type UiNode,
  type UiSnapshot,
} from '../index.js';

function n(id: string, init: Partial<UiNode> = {}, children: UiNode[] = []): UiNode {
  return {
    id,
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

function defaultRoot(platform: Platform): UiNode {
  const context = platform === 'web' ? 'web:T' : 'native';
  return n('r', { role: platform === 'web' ? 'document' : 'screen', context }, [
    n('b', { role: 'button', name: 'Sign in', testId: 'com.shop:id/sign_in', context }),
    n('w', { role: 'webview', context }, [
      n('wc', { role: 'button', name: 'Pay', webContent: true, context }),
    ]),
  ]);
}

interface Calls {
  find: { locator: ResolvedLocator; options: FindOptions | undefined }[];
  tree: (TreeOptions | undefined)[];
  /** The root the next `tree()` returns; tests swap it to simulate UI changes. */
  root: UiNode;
}

function fakeSession(
  platform: Platform,
  find?: (locator: ResolvedLocator) => Promise<FindResult>,
  capabilities: readonly string[] = [],
): { session: DriverSession; calls: Calls } {
  const calls: Calls = { find: [], tree: [], root: defaultRoot(platform) };
  let seq = 0;
  const fail = (): never => {
    throw new Error('not used');
  };
  const session = {
    info: {
      id: 'abc.sess-1',
      platform,
      device: {
        platform,
        osVersion: '1',
        model: 'test',
        emulator: true,
        screen: { width: 400, height: 800, scale: 2, rotation: 0, orientation: 'portrait' },
      },
    },
    capabilities: new Set<string>(capabilities),
    tree: async (options?: TreeOptions): Promise<UiSnapshot> => {
      calls.tree.push(options);
      seq++;
      return {
        snapshotId: `abc.s-${seq}`,
        capturedAt: '2026-11-30T10:00:00.000Z',
        platform,
        screen: { width: 400, height: 800, scale: 2, rotation: 0, orientation: 'portrait' },
        root: calls.root,
        nodeCount: 4,
        truncated: false,
      };
    },
    tap: fail,
    screenshot: fail,
    close: async () => undefined,
    ...(find === undefined
      ? {}
      : {
          find: async (locator: ResolvedLocator, options?: FindOptions) => {
            calls.find.push({ locator, options });
            return find(locator);
          },
        }),
  } as DriverSession;
  return { session, calls };
}

const driverResult: FindResult = {
  snapshotId: 'drv.s-1',
  matches: [],
  total: 0,
  truncated: false,
  searched: 9,
};
const unsupported = async (): Promise<FindResult> => {
  throw new PrismError({ code: 'unsupported', message: 'agent cannot do that' });
};

async function rejection(promise: Promise<unknown>): Promise<PrismError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PrismError) return error;
    throw error;
  }
  throw new Error('expected a rejection');
}

describe('findElements', () => {
  it('asks the driver first, with the platform branch resolved', async () => {
    const { session, calls } = fakeSession('ios', async () => driverResult);
    const loc = by.platform({ android: by.testId('a'), ios: by.testId('signInButton') });
    await expect(findElements(session, loc, { max: 3 })).resolves.toBe(driverResult);
    expect(calls.find).toEqual([
      { locator: { kind: 'testId', value: 'signInButton' }, options: { max: 3 } },
    ]);
    expect(calls.tree).toEqual([]);
  });

  it('delegates by.css to the web driver', async () => {
    const { session, calls } = fakeSession('web', async () => driverResult);
    await expect(
      findElements(session, by.platform({ web: by.css('button.primary'), default: by.text('x') })),
    ).resolves.toBe(driverResult);
    expect(calls.find[0]?.locator).toEqual({ kind: 'css', selector: 'button.primary' });
  });

  it('falls back to tree + host matching when the driver has no find', async () => {
    const { session, calls } = fakeSession('android');
    const result = await findElements(session, by.testId('sign_in'), {
      ancestors: true,
      settle: { maxWaitMs: 200, quietMs: 50 },
      timeoutMs: 1000,
    });
    expect(result.matches.map((m) => m.node.id)).toEqual(['b']);
    expect(result.matches[0]?.ancestors).toHaveLength(1);
    expect(calls.tree).toEqual([{ settle: { maxWaitMs: 200, quietMs: 50 }, timeoutMs: 1000 }]);
  });

  it('falls back when the driver answers unsupported for a host-resolvable locator', async () => {
    const { session, calls } = fakeSession('android', unsupported);
    const result = await findElements(session, by.role('button', { name: 'sign in' }));
    expect(result.total).toBe(1);
    expect(calls.find).toHaveLength(1);
    expect(calls.tree).toHaveLength(1);
  });

  it('asks for webContent nodes only when the locator wants them', async () => {
    const { session, calls } = fakeSession('android');
    expect((await findElements(session, by.role('button', { name: 'Pay' }))).total).toBe(0);
    const withWeb = await findElements(
      session,
      by.role('button', { name: 'Pay', includeWebContent: true }),
    );
    expect(withWeb.total).toBe(1);
    expect(calls.tree).toEqual([{}, { webContent: 'include' }]);
  });

  it('passes other driver errors through', async () => {
    const { session } = fakeSession('android', async () => {
      throw new PrismError({ code: 'agent-crashed', message: 'gone' });
    });
    expect((await rejection(findElements(session, by.text('a')))).code).toBe('agent-crashed');
  });

  it('passes the driver unsupported through when the host cannot resolve the locator either', async () => {
    const { session, calls } = fakeSession('web', unsupported);
    const err = await rejection(findElements(session, by.css('a')));
    expect(err.message).toBe('agent cannot do that');
    expect(calls.tree).toEqual([]);
  });

  it('fails clearly for by.css when the web driver has no find', async () => {
    const { session, calls } = fakeSession('web');
    const err = await rejection(findElements(session, by.css('a')));
    expect(err.code).toBe('unsupported');
    expect(err.message).toMatch(/does not implement find\(\)/);
    expect(calls.tree).toEqual([]);
  });

  it('fails for by.css in a native session before calling the driver', async () => {
    const { session, calls } = fakeSession('android', async () => driverResult);
    const err = await rejection(findElements(session, by.css('a')));
    expect(err.code).toBe('unsupported');
    expect(err.message).toMatch(/only works in web contexts/);
    expect(calls.find).toEqual([]);
  });

  it('lets native queries reach the agent', async () => {
    const { session, calls } = fakeSession('ios', async () => driverResult);
    await findElements(session, { kind: 'native', engine: 'nspredicate', query: "label == 'OK'" });
    expect(calls.find).toHaveLength(1);
  });

  it('fails for native queries when the driver has no find', async () => {
    const { session } = fakeSession('ios');
    const err = await rejection(
      findElements(session, { kind: 'native', engine: 'nspredicate', query: 'x' }),
    );
    expect(err.message).toMatch(/only the on-device agent can resolve/);
  });

  it('fails when the platform locator has no branch for the session', async () => {
    const { session } = fakeSession('web', async () => driverResult);
    const err = await rejection(findElements(session, by.platform({ android: by.testId('a') })));
    expect(err.message).toMatch(/no "web" branch/);
  });

  it('turns a driver element-not-found into an empty result, like the host path', async () => {
    const { session } = fakeSession('android', async () => {
      throw new PrismError({
        code: 'element-not-found',
        message: 'No node matched',
        details: { snapshotId: 'k.s-3', searched: 6, truncated: false },
      });
    });
    await expect(findElements(session, by.text('Log in'))).resolves.toEqual({
      snapshotId: 'k.s-3',
      matches: [],
      total: 0,
      truncated: false,
      searched: 6,
    });
  });

  it('takes the snapshot from details.nearest and passes idle through', async () => {
    const { session } = fakeSession('android', async () => {
      throw new PrismError({
        code: 'element-not-found',
        message: 'No node matched',
        details: {
          searched: 6,
          truncated: true,
          idle: { settled: true, waitedMs: 50 },
          nearest: [{ snapshotId: 'k.s-5', nodeId: 'n5', score: 0.71 }],
        },
      });
    });
    await expect(findElements(session, by.text('Log in'))).resolves.toEqual({
      snapshotId: 'k.s-5',
      matches: [],
      total: 0,
      truncated: true,
      searched: 6,
      idle: { settled: true, waitedMs: 50 },
    });
  });

  it('leaves snapshotId out when the driver does not name the snapshot', async () => {
    const { session } = fakeSession('android', async () => {
      throw new PrismError({
        code: 'element-not-found',
        message: 'No node matched',
        details: { idle: 'bad' },
      });
    });
    const result = await findElements(session, by.text('Log in'));
    expect(result).not.toHaveProperty('snapshotId');
    expect(result).not.toHaveProperty('idle');
    expect(result.total).toBe(0);
  });

  it('fails for native XPath before calling the driver', async () => {
    const { session, calls } = fakeSession('android', async () => driverResult);
    const err = await rejection(
      findElements(session, { kind: 'xpath', expr: '//android.widget.Button' }),
    );
    expect(err.code).toBe('unsupported');
    expect(err.message).toMatch(/XPath on native trees is not implemented yet/);
    expect(calls.find).toEqual([]);
  });

  it('lets web XPath reach the driver', async () => {
    const { session, calls } = fakeSession('web', async () => driverResult);
    await findElements(session, { kind: 'xpath', expr: '//button' });
    expect(calls.find).toHaveLength(1);
  });
});

describe('findElements: scope on the tree fallback', () => {
  const webview = by.role('webview');
  const payInWebView = by.role('button', { includeWebContent: true });

  it('finds a scope from an earlier result again by path in the new snapshot', async () => {
    const { session } = fakeSession('android');
    const first = await findElements(session, webview);
    expect(first.snapshotId).toBe('abc.s-1');
    const scope = { snapshotId: first.snapshotId ?? 'missing', nodeId: 'w' };
    const second = await findElements(session, payInWebView, { scope });
    expect(second.snapshotId).toBe('abc.s-2');
    expect(second.matches.map((m) => m.node.id)).toEqual(['wc']);
  });

  it('uses the path, not the ID, without tree.persistentIds', async () => {
    const { session, calls } = fakeSession('android');
    await findElements(session, webview);
    // Same content at the same path, but the agent renumbered the nodes.
    calls.root = n('r2', { role: 'screen' }, [
      n('x1', { role: 'button', name: 'Sign in', testId: 'com.shop:id/sign_in' }),
      n('x2', { role: 'webview' }, [n('x3', { role: 'button', name: 'Pay', webContent: true })]),
    ]);
    const result = await findElements(session, payInWebView, {
      scope: { snapshotId: 'abc.s-1', nodeId: 'w' },
    });
    expect(result.matches.map((m) => m.node.id)).toEqual(['x3']);
  });

  it('uses the ID with tree.persistentIds, even when the node moved', async () => {
    const { session, calls } = fakeSession('android', undefined, ['tree.persistentIds']);
    await findElements(session, webview);
    calls.root = n('r', { role: 'screen' }, [
      n('banner', { role: 'text', text: 'Offline' }),
      n('b', { role: 'button', name: 'Sign in', testId: 'com.shop:id/sign_in' }),
      n('w', { role: 'webview' }, [n('wc', { role: 'button', name: 'Pay', webContent: true })]),
    ]);
    const result = await findElements(session, payInWebView, {
      scope: { snapshotId: 'abc.s-1', nodeId: 'w' },
    });
    expect(result.matches.map((m) => m.node.id)).toEqual(['wc']);
  });

  it('fails with stale-node when the node at the path shows other content', async () => {
    const { session, calls } = fakeSession('android');
    await findElements(session, webview);
    calls.root = n('r', { role: 'screen' }, [
      n('b', { role: 'button', name: 'Sign in' }),
      n('w', { role: 'list', name: 'Orders' }),
    ]);
    const err = await rejection(
      findElements(session, payInWebView, { scope: { snapshotId: 'abc.s-1', nodeId: 'w' } }),
    );
    expect(err.code).toBe('stale-node');
    expect(err.retryable).toBe(true);
    expect(err.message).toMatch(/now shows different content \(webview became list "Orders"\)/);
    expect(err.details).toMatchObject({
      expected: { role: 'webview' },
      actual: { role: 'list', name: 'Orders' },
    });
  });

  it('fails with stale-node when the node is gone', async () => {
    const { session, calls } = fakeSession('android', undefined, ['tree.persistentIds']);
    await findElements(session, webview);
    calls.root = n('r', { role: 'screen' });
    const err = await rejection(
      findElements(session, payInWebView, { scope: { snapshotId: 'abc.s-1', nodeId: 'w' } }),
    );
    expect(err.code).toBe('stale-node');
    expect(err.message).toMatch(/is gone in snapshot abc.s-2 \(looked up by persistent ID\)/);
  });

  it('fails with stale-snapshot for a snapshot it never returned or no longer remembers', async () => {
    const { session } = fakeSession('android');
    const err = await rejection(
      findElements(session, webview, { scope: { snapshotId: 'zzz.s-9', nodeId: 'w' } }),
    );
    expect(err.code).toBe('stale-snapshot');
    expect(err.message).toMatch(/not one of the last 4 snapshots/);

    await findElements(session, webview); // abc.s-1
    for (let i = 0; i < 4; i++) await findElements(session, webview); // abc.s-2 … abc.s-5
    const evicted = await rejection(
      findElements(session, webview, { scope: { snapshotId: 'abc.s-1', nodeId: 'w' } }),
    );
    expect(evicted.code).toBe('stale-snapshot');
  });

  it('fails with stale-node for a node that was not in the remembered snapshot', async () => {
    const { session } = fakeSession('android');
    await findElements(session, webview);
    const err = await rejection(
      findElements(session, webview, { scope: { snapshotId: 'abc.s-1', nodeId: 'nope' } }),
    );
    expect(err.code).toBe('stale-node');
  });

  it('remembers matches from the driver find for a later fallback', async () => {
    const match = {
      node: { ...n('w', { role: 'webview' }), children: undefined, childCount: 1 },
      path: [1],
      siblingCount: 2,
    };
    const { session } = fakeSession('android', async (locator) => {
      if (locator.kind === 'testId') {
        return {
          snapshotId: 'agent.s-7',
          matches: [match],
          total: 1,
          truncated: false,
          searched: 4,
        } as FindResult;
      }
      throw new PrismError({ code: 'unsupported', message: 'no' });
    });
    await findElements(session, by.testId('webview'));
    const result = await findElements(session, payInWebView, {
      scope: { snapshotId: 'agent.s-7', nodeId: 'w' },
    });
    expect(result.matches.map((m) => m.node.id)).toEqual(['wc']);
  });
});
