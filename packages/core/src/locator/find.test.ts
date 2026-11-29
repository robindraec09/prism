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

function snapshot(platform: Platform): UiSnapshot {
  const context = platform === 'web' ? 'web:T' : 'native';
  return {
    snapshotId: 'abc.s-1',
    capturedAt: '2026-11-30T10:00:00.000Z',
    platform,
    screen: { width: 400, height: 800, scale: 2, rotation: 0, orientation: 'portrait' },
    root: n('r', { role: platform === 'web' ? 'document' : 'screen', context }, [
      n('b', { role: 'button', name: 'Sign in', testId: 'com.shop:id/sign_in', context }),
      n('w', { role: 'webview', context }, [
        n('wc', { role: 'button', name: 'Pay', webContent: true, context }),
      ]),
    ]),
    nodeCount: 4,
    truncated: false,
  };
}

interface Calls {
  find: { locator: ResolvedLocator; options: FindOptions | undefined }[];
  tree: (TreeOptions | undefined)[];
}

function fakeSession(
  platform: Platform,
  find?: (locator: ResolvedLocator) => Promise<FindResult>,
): { session: DriverSession; calls: Calls } {
  const calls: Calls = { find: [], tree: [] };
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
    capabilities: new Set<string>(),
    tree: async (options?: TreeOptions) => {
      calls.tree.push(options);
      return snapshot(platform);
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
});
