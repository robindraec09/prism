import { describe, expect, it, vi } from 'vitest';

import { CdpConnection } from './cdp/connection.js';
import {
  CLOSED_ROOT_CHECK_SOURCE,
  ClosedRootCache,
  FRAME_SETUP_LIMIT_MS,
  closedRootHookSource,
  closedRootWorldSource,
  hasClosedShadowRoot,
  installClosedRootCheck,
  mayLoadExtensions,
  type ClosedRootIo,
} from './closed-roots.js';
import { FakeCdpError, FakeTransport } from './test-utils/fake-cdp.js';

/** A page session for {@link ClosedRootCache.hasClosedRoot}: answers from a script of replies. */
function fakeIo(options: {
  checks?: unknown[];
  closedObjects?: string[];
  whole?: boolean;
  world?: number | undefined;
}): ClosedRootIo & {
  sent: { method: string; params: Record<string, unknown> }[];
  wholeReads: number;
} {
  const checks = [...(options.checks ?? [])];
  const io = {
    sent: [] as { method: string; params: Record<string, unknown> }[],
    wholeReads: 0,
    send<T>(method: string, params: object): Promise<T> {
      const p = params as Record<string, unknown>;
      io.sent.push({ method, params: p });
      if (method === 'Runtime.callFunctionOn') {
        const next = checks.shift();
        if (next instanceof Error) return Promise.reject(next);
        return Promise.resolve(next as T);
      }
      if (method === 'Runtime.getProperties') {
        const items = (p['objectId'] as string).split(',');
        return Promise.resolve({
          result: items.map((item, index) => ({
            name: String(index),
            value: index === 0 ? { value: item.replaceAll(';', ',') } : { objectId: item },
          })),
        } as T);
      }
      if (method === 'DOM.describeNode') {
        const closed = options.closedObjects?.includes(p['objectId'] as string) === true;
        return Promise.resolve({
          node: { children: [{ shadowRoots: [{ shadowRootType: closed ? 'closed' : 'open' }] }] },
        } as T);
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    },
    isolatedWorld: () => Promise.resolve('world' in options ? options.world : 7),
    wholeDocument: () => {
      io.wholeReads++;
      return Promise.resolve(options.whole ?? false);
    },
  };
  return io;
}

const full = (gen: string | null): unknown => ({
  result: { type: 'string', value: JSON.stringify({ mode: 'full', gen }) },
});
const added = (gen: string, ...objects: string[]): unknown =>
  objects.length === 0
    ? { result: { type: 'string', value: JSON.stringify({ mode: 'added', gen }) } }
    : {
        result: {
          type: 'object',
          // The fake's getProperties splits this back into the head and the elements.
          objectId: [JSON.stringify({ mode: 'added', gen }).replaceAll(',', ';'), ...objects].join(
            ',',
          ),
        },
      };

const reports = (io: ReturnType<typeof fakeIo>): unknown[] =>
  io.sent
    .filter((c) => c.method === 'Runtime.callFunctionOn')
    .map((c) => (c.params['arguments'] as { value: unknown }[])[0]?.value);

describe('hasClosedShadowRoot', () => {
  it('finds a closed root in children and shadow roots, and ignores open and UA roots', () => {
    expect(hasClosedShadowRoot({ children: [{ shadowRoots: [{ shadowRootType: 'open' }] }] })).toBe(
      false,
    );
    expect(hasClosedShadowRoot({ shadowRoots: [{ shadowRootType: 'user-agent' }] })).toBe(false);
    expect(
      hasClosedShadowRoot({
        children: [
          {
            shadowRoots: [
              {
                shadowRootType: 'open',
                children: [{ shadowRoots: [{ shadowRootType: 'closed' }] }],
              },
            ],
          },
        ],
      }),
    ).toBe(true);
  });
});

describe('mayLoadExtensions', () => {
  it('flags extension flags other than --disable-extensions', () => {
    expect(mayLoadExtensions(['--load-extension=/x'])).toBe(true);
    expect(mayLoadExtensions(['--disable-extensions-except=/x'])).toBe(true);
    expect(mayLoadExtensions(['--mute-audio', '--disable-renderer-accessibility'])).toBe(false);
    // The launcher's own default turns extensions off; passing it again must not stop the check.
    expect(mayLoadExtensions(['--disable-extensions'])).toBe(false);
  });
});

describe('closed-root page scripts', () => {
  it('are valid scripts that carry the session secret', () => {
    for (const source of [closedRootHookSource('s3cr3t'), closedRootWorldSource('s3cr3t')]) {
      expect(() => new Function(source)).not.toThrow();
      expect(source).toContain('"s3cr3t"');
    }
    expect(() => new Function(`return (${CLOSED_ROOT_CHECK_SOURCE})`)).not.toThrow();
  });
});

describe('ClosedRootCache.noteTarget', () => {
  it('ignores its own target, frames and workers, and stops for any other document target', () => {
    const cache = new ClosedRootCache('OWN');
    cache.noteTarget({ targetId: 'OWN', type: 'page' });
    // browser_ui: Chrome's own WebUI (omnibox popup and the like), created at launch on CI.
    for (const type of [
      'iframe',
      'browser_ui',
      'worker',
      'service_worker',
      'shared_worker',
      'browser',
      'tab',
    ]) {
      cache.noteTarget({ targetId: 'X', type });
    }
    expect(cache.disabled).toBeUndefined();
    cache.noteTarget({ targetId: 'POPUP', type: 'page' });
    expect(cache.disabled).toBe('a page target appeared (POPUP)');
    const other = new ClosedRootCache('OWN');
    other.noteTarget({ targetId: 'Y' });
    expect(other.disabled).toBe('a unknown target appeared (Y)');
  });

  it('makes a random secret per session', () => {
    expect(new ClosedRootCache('A').secret).not.toBe(new ClosedRootCache('A').secret);
  });
});

describe('ClosedRootCache.hasClosedRoot', () => {
  it('reads the whole DOM, and passes its answer to the next check', async () => {
    const cache = new ClosedRootCache('OWN');
    const io = fakeIo({ checks: [full('g1'), added('g2'), added('g3')] });
    expect(await cache.hasClosedRoot(io)).toBe(false);
    expect(await cache.hasClosedRoot(io)).toBe(false);
    expect(await cache.hasClosedRoot(io)).toBe(false);
    expect(reports(io)).toEqual([null, { gen: 'g1', closed: false }, { gen: 'g2', closed: false }]);
    expect(io.wholeReads).toBe(1);
    expect(cache.stats).toEqual({ whole: 1, incremental: 2, described: 0 });
    const call = io.sent.find((c) => c.method === 'Runtime.callFunctionOn');
    expect(call?.params).toMatchObject({ executionContextId: 7, objectGroup: 'prism' });
  });

  it('describes each added subtree, and reports a closed root it finds', async () => {
    const cache = new ClosedRootCache('OWN');
    const io = fakeIo({
      checks: [added('g1', 'el-1', 'el-2'), full('g2')],
      closedObjects: ['el-2'],
    });
    expect(await cache.hasClosedRoot(io)).toBe(true);
    const described = io.sent.filter((c) => c.method === 'DOM.describeNode');
    expect(described.map((c) => c.params)).toEqual([
      { objectId: 'el-1', depth: -1, pierce: true },
      { objectId: 'el-2', depth: -1, pierce: true },
    ]);
    expect(cache.stats.described).toBe(2);
    await cache.hasClosedRoot(io);
    expect(reports(io)[1]).toEqual({ gen: 'g1', closed: true });
  });

  it('does not report a check whose read cannot make the document clean (gen null)', async () => {
    const cache = new ClosedRootCache('OWN');
    const io = fakeIo({ checks: [full(null), full('g1')] });
    await cache.hasClosedRoot(io);
    await cache.hasClosedRoot(io);
    expect(reports(io)).toEqual([null, null]);
  });

  it('reads the whole DOM when the page script throws or there is no isolated world', async () => {
    const thrown = fakeIo({
      checks: [{ result: {}, exceptionDetails: { text: 'x' } }],
      whole: true,
    });
    expect(await new ClosedRootCache('OWN').hasClosedRoot(thrown)).toBe(true);
    expect(thrown.wholeReads).toBe(1);
    const noWorld = fakeIo({ world: undefined });
    await new ClosedRootCache('OWN').hasClosedRoot(noWorld);
    expect(noWorld.wholeReads).toBe(1);
    expect(noWorld.sent).toEqual([]);
  });

  it('passes command errors on (a navigation is retried by the caller)', async () => {
    const io = fakeIo({ checks: [new Error('Execution context was destroyed.')] });
    await expect(new ClosedRootCache('OWN').hasClosedRoot(io)).rejects.toThrow(/destroyed/);
  });

  it('forgets a report when a check fails, so the next check reads the whole DOM', async () => {
    const cache = new ClosedRootCache('OWN');
    const io = fakeIo({ checks: [full('g1'), new Error('cancelled'), full('g2')] });
    await cache.hasClosedRoot(io);
    await expect(cache.hasClosedRoot(io)).rejects.toThrow();
    await cache.hasClosedRoot(io);
    expect(reports(io)).toEqual([null, { gen: 'g1', closed: false }, null]);
  });

  it('reads the whole DOM when a target appears during an incremental check, and from then on', async () => {
    const cache = new ClosedRootCache('OWN');
    const io = fakeIo({ checks: [added('g1', 'el-1')], whole: true });
    const send = io.send.bind(io);
    // A popup appears while the added subtree is described.
    io.send = <T>(method: string, params: object): Promise<T> => {
      if (method === 'DOM.describeNode') cache.noteTarget({ targetId: 'P', type: 'page' });
      return send<T>(method, params);
    };
    expect(await cache.hasClosedRoot(io)).toBe(true);
    expect(io.wholeReads).toBe(1);
    expect(cache.disabled).toMatch(/page target/);
    const after = fakeIo({});
    await cache.hasClosedRoot(after);
    expect(after.sent).toEqual([]);
    expect(after.wholeReads).toBe(1);
  });
});

describe('ClosedRootCache.noteFrame', () => {
  it('reads the whole DOM and reports nothing while a child frame loads', async () => {
    const cache = new ClosedRootCache('OWN');
    cache.noteFrame('Page.frameStartedLoading', { frameId: 'OWN' });
    cache.noteFrame('Page.frameStartedLoading', { frameId: 'CHILD' });
    const io = fakeIo({ checks: [added('g1', 'el-1'), full('g2'), added('g3')] });
    expect(await cache.hasClosedRoot(io)).toBe(false);
    expect(io.wholeReads).toBe(1);
    expect(io.sent.some((c) => c.method === 'DOM.describeNode')).toBe(false);
    cache.noteFrame('Page.frameStoppedLoading', { frameId: 'CHILD' });
    await cache.hasClosedRoot(io);
    await cache.hasClosedRoot(io);
    // The check made while the frame loaded is not reported; the next full read is.
    expect(reports(io)).toEqual([null, null, { gen: 'g2', closed: false }]);
    expect(cache.stats).toEqual({ whole: 2, incremental: 1, described: 0 });
  });

  it('follows each child frame’s latest event, and forgets all on a main-frame commit', async () => {
    const cache = new ClosedRootCache('OWN');
    const loading = async (): Promise<boolean> => {
      const io = fakeIo({ checks: [added('g')] });
      await cache.hasClosedRoot(io);
      return io.wholeReads === 1;
    };
    // A frame that comes into the page's process when its document commits.
    cache.noteFrame('Page.frameAttached', { frameId: 'A' });
    expect(await loading()).toBe(true);
    cache.noteFrame('Page.lifecycleEvent', { frameId: 'A', name: 'DOMContentLoaded' });
    expect(await loading()).toBe(false);
    cache.noteFrame('Page.frameNavigated', { frame: { id: 'A', parentId: 'OWN' } });
    expect(await loading()).toBe(true);
    cache.noteFrame('Page.lifecycleEvent', { frameId: 'A', name: 'load' });
    expect(await loading()).toBe(true);
    cache.noteFrame('Page.frameStoppedLoading', { frameId: 'A' });
    expect(await loading()).toBe(false);
    cache.noteFrame('Page.lifecycleEvent', { frameId: 'B', name: 'init' });
    cache.noteFrame('Page.lifecycleEvent', { frameId: 'OWN', name: 'init' });
    expect(await loading()).toBe(true);
    // The main frame commits a new document: B gets no other event.
    cache.noteFrame('Page.frameNavigated', { frame: { id: 'OWN' } });
    expect(await loading()).toBe(false);
  });

  it('ends a frame only from the session that reported it last (a process swap)', async () => {
    const cache = new ClosedRootCache('OWN');
    const io = (): ReturnType<typeof fakeIo> => fakeIo({ checks: [added('g')] });
    cache.noteFrame('Page.frameAttached', { frameId: 'F' }, 'OLD');
    cache.noteFrame('Page.lifecycleEvent', { frameId: 'F', name: 'init' }, 'NEW');
    cache.noteFrame('Page.frameDetached', { frameId: 'F', reason: 'swap' }, 'OLD');
    cache.noteFrame('Page.frameStoppedLoading', { frameId: 'F' }, 'OLD');
    cache.forgetSession('OLD');
    const still = io();
    await cache.hasClosedRoot(still);
    expect(still.wholeReads).toBe(1);
    cache.noteFrame('Page.lifecycleEvent', { frameId: 'F', name: 'DOMContentLoaded' }, 'NEW');
    const done = io();
    await cache.hasClosedRoot(done);
    expect(done.wholeReads).toBe(0);
  });

  it('ends a frame only with the DOMContentLoaded of its latest document', async () => {
    const cache = new ClosedRootCache('OWN');
    const wholeReads = async (): Promise<number> => {
      const io = fakeIo({ checks: [added('g')] });
      await cache.hasClosedRoot(io);
      return io.wholeReads;
    };
    cache.noteFrame('Page.lifecycleEvent', { frameId: 'F', name: 'init', loaderId: 'L1' });
    cache.noteFrame('Page.lifecycleEvent', { frameId: 'F', name: 'init', loaderId: 'L2' });
    // frameStartedLoading names no loader: it keeps L2.
    cache.noteFrame('Page.frameStartedLoading', { frameId: 'F' });
    cache.noteFrame('Page.lifecycleEvent', {
      frameId: 'F',
      name: 'DOMContentLoaded',
      loaderId: 'L1',
    });
    expect(await wholeReads()).toBe(1);
    cache.noteFrame('Page.frameNavigated', {
      frame: { id: 'G', parentId: 'OWN', loaderId: 'M1' },
    });
    cache.noteFrame('Page.lifecycleEvent', {
      frameId: 'F',
      name: 'DOMContentLoaded',
      loaderId: 'L2',
    });
    cache.noteFrame('Page.lifecycleEvent', {
      frameId: 'G',
      name: 'DOMContentLoaded',
      loaderId: 'M0',
    });
    expect(await wholeReads()).toBe(1);
    cache.noteFrame('Page.lifecycleEvent', {
      frameId: 'G',
      name: 'DOMContentLoaded',
      loaderId: 'M1',
    });
    expect(await wholeReads()).toBe(0);
  });

  it('keeps the loader across events that name none, and only for the same session', async () => {
    const cache = new ClosedRootCache('OWN');
    const wholeReads = async (): Promise<number> => {
      const io = fakeIo({ checks: [added('g')] });
      await cache.hasClosedRoot(io);
      return io.wholeReads;
    };
    const dcl = (frameId: string, loaderId?: string, session = ''): void =>
      cache.noteFrame(
        'Page.lifecycleEvent',
        { frameId, name: 'DOMContentLoaded', ...(loaderId === undefined ? {} : { loaderId }) },
        session,
      );
    // A frameNavigated without a loader keeps the init's L2.
    cache.noteFrame('Page.lifecycleEvent', { frameId: 'F', name: 'init', loaderId: 'L2' });
    cache.noteFrame('Page.frameNavigated', { frame: { id: 'F', parentId: 'OWN' } });
    dcl('F', 'L1');
    expect(await wholeReads()).toBe(1);
    // A DOMContentLoaded that names no loader still ends the frame, as before P0-27o.
    dcl('F');
    expect(await wholeReads()).toBe(0);
    // Another session's start does not inherit this session's loader.
    cache.noteFrame('Page.lifecycleEvent', { frameId: 'H', name: 'init', loaderId: 'N1' });
    cache.noteFrame('Page.frameAttached', { frameId: 'H' }, 'C1');
    dcl('H', 'N1');
    expect(await wholeReads()).toBe(1);
    dcl('H', 'N0', 'C1');
    expect(await wholeReads()).toBe(0);
    // frameStoppedLoading ends a frame whatever its loader.
    cache.noteFrame('Page.lifecycleEvent', { frameId: 'K', name: 'commit', loaderId: 'P2' });
    cache.noteFrame('Page.frameStoppedLoading', { frameId: 'K' });
    expect(await wholeReads()).toBe(0);
  });

  it('forgets a frame that is detached while it loads', async () => {
    const cache = new ClosedRootCache('OWN');
    cache.noteFrame('Page.frameStartedLoading', { frameId: 'CHILD' });
    cache.noteFrame('Page.frameDetached', { frameId: 'CHILD' });
    const io = fakeIo({ checks: [added('g1')] });
    await cache.hasClosedRoot(io);
    expect(io.wholeReads).toBe(0);
  });
});

describe('installClosedRootCheck', () => {
  const signal = new AbortController().signal;
  const target = { targetId: 'OWN', sessionId: 'S1', worldName: 'prism' };

  it('turns on target discovery, then installs the world script before the hook', async () => {
    const transport = new FakeTransport();
    const cdp = new CdpConnection(transport);
    const cache = await installClosedRootCheck(cdp, target, [], signal);
    expect(cache).toBeDefined();
    expect(transport.sent.map((c) => [c.method, c.sessionId, c.params['worldName']])).toEqual([
      ['Target.setDiscoverTargets', undefined, undefined],
      ['Target.setAutoAttach', 'S1', undefined],
      ['Page.addScriptToEvaluateOnNewDocument', 'S1', 'prism'],
      ['Page.addScriptToEvaluateOnNewDocument', 'S1', undefined],
    ]);
    // No target filter: Chrome would leave filtered-out workers paused for good.
    expect(transport.sent[1]?.params).toEqual({
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
    expect(transport.sent[2]?.params['source']).toBe(closedRootWorldSource(cache?.secret ?? ''));
    expect(transport.sent[3]?.params['source']).toBe(closedRootHookSource(cache?.secret ?? ''));
    expect(transport.sent[3]?.params['runImmediately']).toBeUndefined();

    transport.emit('Target.targetCreated', { targetInfo: { targetId: 'OWN', type: 'page' } });
    transport.emit('Target.targetCreated', {
      targetInfo: { targetId: 'W', type: 'service_worker' },
    });
    expect(cache?.disabled).toBeUndefined();
    // Frame events of another session do not count; the page session's do.
    transport.emit('Page.frameStartedLoading', { frameId: 'F' }, 'OTHER');
    const quiet = fakeIo({ checks: [added('g1')] });
    await cache?.hasClosedRoot(quiet);
    expect(quiet.wholeReads).toBe(0);
    transport.emit('Page.frameStartedLoading', { frameId: 'F' }, 'S1');
    const loading = fakeIo({ checks: [added('g2')] });
    await cache?.hasClosedRoot(loading);
    expect(loading.wholeReads).toBe(1);

    transport.emit('Target.targetInfoChanged', { targetInfo: { targetId: 'P', type: 'page' } });
    expect(cache?.disabled).toMatch(/page target appeared \(P\)/);
  });

  it('resumes a frame target whose setup is never answered, after FRAME_SETUP_LIMIT_MS', async () => {
    const transport = new FakeTransport();
    const cache = await installClosedRootCheck(new CdpConnection(transport), target, [], signal);
    expect(cache).toBeDefined();
    transport.held.add('Page.enable');
    vi.useFakeTimers();
    try {
      transport.emit(
        'Target.attachedToTarget',
        { sessionId: 'C1', targetInfo: { targetId: 'F1', type: 'iframe' } },
        'S1',
      );
      const resumed = (): boolean =>
        transport.sent.some(
          (c) => c.sessionId === 'C1' && c.method === 'Runtime.runIfWaitingForDebugger',
        );
      await vi.advanceTimersByTimeAsync(FRAME_SETUP_LIMIT_MS - 1);
      expect(resumed()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(resumed()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sets up frame targets before resuming them, counts them as loading, and lets workers go', async () => {
    const transport = new FakeTransport();
    const cache = await installClosedRootCheck(new CdpConnection(transport), target, [], signal);
    const loading = async (): Promise<boolean> => {
      const io = fakeIo({ checks: [added('g')] });
      await cache?.hasClosedRoot(io);
      return io.wholeReads === 1;
    };
    transport.sent.length = 0;
    transport.emit(
      'Target.attachedToTarget',
      { sessionId: 'C1', targetInfo: { targetId: 'F1', type: 'iframe' } },
      'S1',
    );
    transport.emit(
      'Target.attachedToTarget',
      { sessionId: 'W1', targetInfo: { targetId: 'W', type: 'worker' } },
      'S1',
    );
    // Another page's frames are not this session's.
    transport.emit(
      'Target.attachedToTarget',
      { sessionId: 'X1', targetInfo: { targetId: 'FX', type: 'iframe' } },
      'OTHER',
    );
    await transport.untilAnswered((c) => c.method === 'Target.detachFromTarget');
    await transport.untilAnswered(
      (c) => c.method === 'Runtime.runIfWaitingForDebugger' && c.sessionId === 'C1',
    );
    const c1 = transport.sent.filter((c) => c.sessionId === 'C1').map((c) => c.method);
    expect(c1).toEqual([
      'Page.enable',
      'Page.setLifecycleEventsEnabled',
      'Target.setAutoAttach',
      'Runtime.runIfWaitingForDebugger',
    ]);
    expect(transport.sent.some((c) => c.sessionId === 'X1')).toBe(false);
    expect(
      transport.sent.find((c) => c.sessionId === 'C1' && c.method === 'Target.setAutoAttach')
        ?.params,
    ).toEqual({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    expect(await loading()).toBe(true);
    // The child's own lifecycle event, then a frame its own child session reported.
    transport.emit('Page.lifecycleEvent', { frameId: 'F1', name: 'DOMContentLoaded' }, 'C1');
    expect(await loading()).toBe(false);
    transport.emit('Page.frameStartedLoading', { frameId: 'F2' }, 'C1');
    expect(await loading()).toBe(true);
    transport.emit('Target.detachedFromTarget', { sessionId: 'C1' });
    expect(await loading()).toBe(false);
  });

  it('stays off with launch flags that may load extensions', async () => {
    const transport = new FakeTransport();
    const cache = await installClosedRootCheck(
      new CdpConnection(transport),
      target,
      ['--load-extension=/ext'],
      signal,
    );
    expect(cache).toBeUndefined();
    expect(transport.sent).toEqual([]);
  });

  it('stays off when the browser refuses the scripts', async () => {
    const transport = new FakeTransport({
      'Page.addScriptToEvaluateOnNewDocument': () => {
        throw new FakeCdpError(-32601, "'Page.addScriptToEvaluateOnNewDocument' wasn't found");
      },
    });
    expect(await installClosedRootCheck(new CdpConnection(transport), target, [], signal)).toBe(
      undefined,
    );
  });
});
