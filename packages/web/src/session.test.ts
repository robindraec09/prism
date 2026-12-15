import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';

import { isPrismError, maskSecrets, type PrismError, type UiNode } from '@prismtest/core';
import { describe, expect, it, vi } from 'vitest';

import { CdpConnection } from './cdp/connection.js';
import type { CdpCookie, CdpCookieParam } from './cookies.js';
import { BROWSER_QUERY_SOURCE } from './find.js';
import {
  FIND_DONE_SOURCE,
  FIND_SOURCE,
  FOCUSED_ELEMENT_EXPRESSION,
  IDLE_SOURCE,
  INPUT_PROBE_ARM_SOURCE,
  INPUT_PROBE_READ_EXPRESSION,
  NEXT_FRAMES_EXPRESSION,
  SNAPSHOT_FACTS_SOURCE,
} from './page-scripts.js';
import {
  ChromiumSession,
  keyForChar,
  navigationOutcome,
  networkServicePid,
  networkServiceSeen,
} from './session.js';
import { FakeCdpError, FakeTransport, type Handler } from './test-utils/fake-cdp.js';
import { FakePage } from './test-utils/fake-page.js';
import {
  closedDetailsProbes,
  scrollCandidates,
  type CdpAxNode,
  type CdpCaptureSnapshot,
} from './tree.js';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/fixture-page.cdp.json', import.meta.url), 'utf8'),
) as { dom: CdpCaptureSnapshot; ax: CdpAxNode[] };

// A 2x1 PNG header is enough for imageSize().
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000020000000108060000001f15c489',
  'hex',
).toString('base64');

type InspectionOverrides = Record<string, unknown>;

/** The recorded accessibility node of a backend node, chosen as the snapshot chooses it. */
function recordedAx(backendNodeId: number): CdpAxNode | undefined {
  const own = fixture.ax.filter((n) => n.backendDOMNodeId === backendNodeId);
  return own.find((n) => !n.ignored) ?? own[0];
}

/** Backend node ID of the fixture's disabled "Save" button (the default query hit). */
const SAVE = 40;

function setup(
  options: {
    inspection?: InspectionOverrides;
    handlers?: Record<string, Handler>;
    hits?: number[];
  } = {},
) {
  let inspection: InspectionOverrides = {
    connected: true,
    rect: { x: 10, y: 20, width: 100, height: 30 },
    point: { x: 60, y: 35 },
    visible: true,
    zeroSize: false,
    offScreen: false,
    disabled: false,
    obscured: false,
    obscuredBy: null,
    stable: true,
    // Sent only for typing; a text field unless a test says otherwise.
    textField: { readOnly: false },
    ...options.inspection,
  };
  const names = new Map<number, string | null>();
  const roles = new Map<number, string>();
  const page = new FakePage(fixture.dom, fixture.ax);
  page.hits = options.hits ?? [SAVE];
  const transport = new FakeTransport({
    'DOMSnapshot.captureSnapshot': () => fixture.dom,
    'Accessibility.getFullAXTree': () => ({ nodes: fixture.ax }),
    'Page.getLayoutMetrics': () => ({
      cssLayoutViewport: { clientWidth: 800, clientHeight: 600 },
      cssVisualViewport: { pageX: 0, pageY: 627 },
    }),
    'Runtime.evaluate': (params) => {
      const expression = String(params['expression']);
      if (expression.includes('devicePixelRatio')) {
        return { result: { value: { width: 800, height: 600, scale: 1 } } };
      }
      if (expression.includes('MutationObserver')) {
        return { result: { value: { settled: true, waitedMs: 50, animating: false } } };
      }
      return { result: { objectId: 'doc' } };
    },
    'Runtime.getProperties': (params) => {
      const objectId = String(params['objectId']);
      // The snapshot path's query result: the hits as an array of elements.
      return (
        page.properties(objectId) ?? {
          result: [
            ...page.hits.map((id, i) => ({ name: String(i), value: { objectId: `el-${id}` } })),
            { name: 'length', value: {} },
          ],
        }
      );
    },
    'DOM.describeNode': (params) =>
      page.describe(String(params['objectId']), Number(params['depth'] ?? 0)),
    'DOM.resolveNode': (params) => {
      const id = Number(params['backendNodeId']);
      return { object: { objectId: id === page.documentBackendNodeId ? 'doc' : `el-${id}` } };
    },
    'Runtime.callFunctionOn': (params) => {
      const source = String(params['functionDeclaration']);
      const answer = page.call(params);
      if (answer !== undefined) return answer;
      if (source === BROWSER_QUERY_SOURCE) return { result: { objectId: 'query-result' } };
      if (source.includes('elementFromPoint')) {
        const original = (params['arguments'] as { objectId?: string }[])[0]?.objectId ?? '';
        const node = nodesByBackend?.get(Number(original.slice(3)));
        const fingerprint =
          node === undefined
            ? undefined
            : { nativeType: node.nativeType, testId: node.testId, text: node.text, roleAttrs: [] };
        return { result: { value: { fingerprint, ...inspection } } };
      }
      return { result: { value: { status: 'ok', selected: true, what: 'input' } } };
    },
    'Accessibility.getPartialAXTree': (params) => {
      const id =
        params['backendNodeId'] === undefined
          ? page.backendOf(String(params['objectId']))
          : Number(params['backendNodeId']);
      let node: CdpAxNode = recordedAx(id) ?? { nodeId: '1', ignored: true, backendDOMNodeId: id };
      const role = roles.get(id);
      if (role !== undefined) node = { ...node, ignored: false, role: { value: role } };
      if (names.has(id)) node = { ...node, name: { value: names.get(id) ?? '' } };
      return { nodes: [node] };
    },
    'Page.captureScreenshot': () => ({ data: PNG }),
    ...options.handlers,
  });
  const cdp = new CdpConnection(transport);
  let shutdowns = 0;
  const session = new ChromiumSession({
    cdp,
    sessionId: 'S1',
    targetId: 'TARGET1',
    instanceId: 'abcdefgh',
    testIdAttribute: 'data-testid',
    info: {
      id: 'abcdefgh.sess-1',
      platform: 'web',
      device: {
        platform: 'web',
        osVersion: 'Linux 6',
        model: 'desktop',
        emulator: false,
        screen: { width: 800, height: 600, scale: 1, rotation: 0, orientation: 'landscape' },
      },
    },
    shutdown: async () => {
      shutdowns++;
    },
  });
  const setInspection = (overrides: InspectionOverrides) => {
    inspection = { ...inspection, ...overrides };
  };
  return { transport, session, page, setInspection, names, roles, shutdowns: () => shutdowns };
}

let nodesByBackend: Map<number, UiNode> | undefined;

async function snapshotWith(session: ChromiumSession) {
  const snapshot = await session.tree({ include: { raw: true } });
  const all = (n: UiNode): UiNode[] => [n, ...n.children.flatMap(all)];
  const nodes = all(snapshot.root);
  nodesByBackend = new Map(nodes.map((n) => [n.raw?.['backendNodeId'] as number, n]));
  const pick = (predicate: (n: UiNode) => boolean) => {
    const node = nodes.find(predicate);
    if (node === undefined) throw new Error('node not found');
    return { node, ref: { snapshotId: snapshot.snapshotId, nodeId: node.id } };
  };
  return { snapshot, pick };
}

const full = { visible: true, enabled: true, onScreen: true, unobscured: true } as const;

describe('ChromiumSession.tree', () => {
  it('captures a snapshot with this session’s instance id and context', async () => {
    const { session, transport } = setup();
    const snapshot = await session.tree();
    expect(snapshot.snapshotId).toBe('abcdefgh.s-1');
    expect(snapshot.platform).toBe('web');
    expect(snapshot.root.context).toBe('web:TARGET1');
    expect(transport.sent.every((c) => c.sessionId === 'S1')).toBe(true);
    expect((await session.tree()).snapshotId).toBe('abcdefgh.s-2');
  });

  it('settles first when asked, and reports the idle signal', async () => {
    const { session } = setup();
    const snapshot = await session.tree({ settle: { maxWaitMs: 200, quietMs: 50 } });
    expect(snapshot.idle).toEqual({ settled: true, waitedMs: 50, animating: false });
  });

  it('captures a subtree given a node ref', async () => {
    const { session } = setup();
    const { pick } = await snapshotWith(session);
    const { ref } = pick((n) => n.testId === 'save');
    const sub = await session.tree({ root: ref });
    expect(sub.root.testId).toBe('save');
  });

  /** The fixture without DOM rects, and a page-side answer that reads sizes from the rects. */
  function withoutRects() {
    const doc = fixture.dom.documents[0];
    if (doc === undefined) throw new Error('no document');
    const { scrollRects, clientRects, ...layout } = doc.layout;
    const bare: CdpCaptureSnapshot = { ...fixture.dom, documents: [{ ...doc, layout }] };
    const layoutOf = (backendNodeId: number) =>
      doc.layout.nodeIndex.indexOf((doc.nodes.backendNodeId ?? []).indexOf(backendNodeId));
    const facts: Handler = (params) => {
      if (params['functionDeclaration'] !== SNAPSHOT_FACTS_SOURCE) return { result: {} };
      const [kinds, ...els] = params['arguments'] as [
        { value: number[] },
        ...{ objectId: string }[],
      ];
      return {
        result: {
          value: els.map(({ objectId }, i) => {
            if (kinds.value[i] === 1) return false;
            const l = layoutOf(Number(objectId.slice(3)));
            const [, , sw, sh] = scrollRects?.[l] ?? [];
            const [, , cw, ch] = clientRects?.[l] ?? [];
            return [sw, cw, sh, ch];
          }),
        },
      };
    };
    return { bare, facts };
  }

  const comparable = (snapshot: { snapshotId: string; capturedAt: string }) => {
    const { snapshotId: _a, capturedAt: _b, ...fields } = snapshot;
    return fields;
  };

  it('captures without DOM rects and reads the sizes of the scroll candidates in an isolated world', async () => {
    const { bare, facts } = withoutRects();
    const reference = await setup().session.tree({ include: { raw: true } });
    const { session, transport } = setup({
      handlers: {
        'DOMSnapshot.captureSnapshot': () => bare,
        'Page.createIsolatedWorld': () => ({ executionContextId: 77 }),
        'Runtime.callFunctionOn': facts,
      },
    });
    const snapshot = await session.tree({ include: { raw: true } });
    const capture = transport.sent.find((c) => c.method === 'DOMSnapshot.captureSnapshot');
    expect(capture?.params['includeDOMRects']).toBeUndefined();
    const world = transport.sent.find((c) => c.method === 'Page.createIsolatedWorld');
    expect(world?.params).toMatchObject({ frameId: 'TARGET1' });
    const resolves = transport.sent.filter((c) => c.method === 'DOM.resolveNode');
    expect(resolves.map((c) => c.params['backendNodeId'])).toEqual([
      ...scrollCandidates(bare),
      ...closedDetailsProbes(bare).map((p) => p.child),
    ]);
    expect(resolves.every((c) => c.params['executionContextId'] === 77)).toBe(true);
    // Called on the first element: no extra round trip for the document.
    const call = transport.sent.find(
      (c) => c.params['functionDeclaration'] === SNAPSHOT_FACTS_SOURCE,
    );
    expect(call?.params['objectId']).toBe(`el-${String(scrollCandidates(bare)[0])}`);
    expect(transport.methods()).not.toContain('DOM.enable');
    expect(comparable(snapshot)).toEqual(comparable(reference));
  });

  it('makes the isolated world once per document', async () => {
    const { bare, facts } = withoutRects();
    let context = 1;
    const { session, transport } = setup({
      handlers: {
        'DOMSnapshot.captureSnapshot': () => bare,
        'Page.createIsolatedWorld': () => ({ executionContextId: context++ }),
        'Runtime.callFunctionOn': facts,
      },
    });
    await session.tree();
    await session.tree();
    const worlds = () => transport.methods().filter((m) => m === 'Page.createIsolatedWorld');
    expect(worlds()).toHaveLength(1);
    // A subframe's navigation keeps it; the main frame's does not.
    transport.emit('Page.frameNavigated', { frame: { id: 'SUB', parentId: 'TARGET1' } }, 'S1');
    await session.tree();
    expect(worlds()).toHaveLength(1);
    transport.emit('Page.frameNavigated', { frame: { id: 'TARGET1' } }, 'S1');
    await session.tree();
    expect(worlds()).toHaveLength(2);
    const last = transport.sent.filter((c) => c.method === 'DOM.resolveNode').at(-1);
    expect(last?.params['executionContextId']).toBe(2);
  });

  it('keeps going when one element cannot be resolved or the page script fails', async () => {
    const { bare, facts } = withoutRects();
    const scroller = scrollCandidates(bare)[0];
    const reference = await setup().session.tree();
    const scrollerNode = (s: UiNode): UiNode[] => [
      ...(s.scrollable && s.role !== 'document' ? [s] : []),
      ...s.children.flatMap(scrollerNode),
    ];
    expect(scrollerNode(reference.root).length).toBeGreaterThan(0);

    const gone = setup({
      handlers: {
        'DOMSnapshot.captureSnapshot': () => bare,
        'Runtime.callFunctionOn': facts,
        'DOM.resolveNode': (params) => {
          if (params['backendNodeId'] === scroller) {
            throw new FakeCdpError(-32000, 'No node with given id found');
          }
          return { object: { objectId: `el-${String(params['backendNodeId'])}` } };
        },
      },
    });
    const without = await gone.session.tree();
    expect(scrollerNode(without.root)).toHaveLength(scrollerNode(reference.root).length - 1);

    const failing = setup({
      handlers: {
        'DOMSnapshot.captureSnapshot': () => bare,
        'Runtime.callFunctionOn': () => ({
          result: {},
          exceptionDetails: { text: 'Uncaught', exception: { description: 'boom' } },
        }),
      },
    });
    const none = await failing.session.tree();
    expect(scrollerNode(none.root)).toEqual([]);
    for (const t of [gone.transport, failing.transport]) {
      expect(t.methods()).toContain('Runtime.releaseObjectGroup');
    }
  });

  it('starts over when the page navigates while the sizes are read, with a fresh object group', async () => {
    const { bare, facts } = withoutRects();
    let lost = 1;
    const { session, transport } = setup({
      handlers: {
        'DOMSnapshot.captureSnapshot': () => bare,
        'Runtime.callFunctionOn': facts,
        'DOM.resolveNode': (params) => {
          if (lost > 0) {
            lost--;
            throw new FakeCdpError(-32000, 'Cannot find context with specified id');
          }
          return { object: { objectId: `el-${String(params['backendNodeId'])}` } };
        },
      },
    });
    const reference = await setup().session.tree();
    const snapshot = await session.tree();
    expect(comparable(snapshot)).toMatchObject({ nodeCount: reference.nodeCount });
    expect(transport.methods().filter((m) => m === 'DOMSnapshot.captureSnapshot').length).toBe(2);
    const groups = transport.sent
      .filter((c) => c.method === 'Runtime.releaseObjectGroup')
      .map((c) => String(c.params['objectGroup']))
      .filter((g) => g.startsWith('prism-facts-'));
    expect(groups).toHaveLength(2);
    expect(new Set(groups).size).toBe(2);
  });
});

describe('ChromiumSession.tap', () => {
  it('clicks at the checked point with mouse move, press and release', async () => {
    const { session, transport } = setup();
    const { pick } = await snapshotWith(session);
    const { ref } = pick((n) => n.testId === 'email');
    const result = await session.tap({ node: ref }, { checks: full });
    expect(result.at).toEqual({ x: 60, y: 35 });
    expect(result.match).toBeUndefined();
    const mouse = transport.sent.filter((c) => c.method === 'Input.dispatchMouseEvent');
    expect(mouse.map((c) => c.params['type'])).toEqual([
      'mouseMoved',
      'mousePressed',
      'mouseReleased',
    ]);
    expect(mouse[1]?.params).toMatchObject({ x: 60, y: 35, button: 'left', clickCount: 1 });
  });

  it('retargets a non-actionable node to its actionable ancestor (§9.2)', async () => {
    const { session, transport } = setup();
    const { pick } = await snapshotWith(session);
    const bold = pick((n) => n.nativeType === 'b');
    const button = pick((n) => n.testId === 'save');
    const result = await session.tap({ node: bold.ref }, { checks: full });
    expect(result.actedOn).toMatchObject({
      nodeId: button.node.id,
      role: 'button',
      nativeType: 'button',
    });
    const call = transport.sent.find((c) => c.method === 'Runtime.callFunctionOn');
    // Checks run on the button; the original <b> is passed for the click point and fingerprint.
    expect(call?.params['objectId']).toBe(`el-${String(button.node.raw?.['backendNodeId'])}`);
    expect((call?.params['arguments'] as { objectId?: string }[])[0]?.objectId).toBe(
      `el-${String(bold.node.raw?.['backendNodeId'])}`,
    );
  });

  it('reports the first failing check in protocol order, and does not click', async () => {
    const { session, transport, setInspection } = setup();
    const { pick } = await snapshotWith(session);
    const { ref } = pick((n) => n.testId === 'email');
    setInspection({ offScreen: true, disabled: true, obscured: true, obscuredBy: 'div#cover' });
    const offScreen = await session.tap({ node: ref }, { checks: full }).catch((e: unknown) => e);
    expect(offScreen).toMatchObject({
      code: 'not-interactable',
      reason: 'off-screen',
      retryable: true,
    });

    setInspection({ offScreen: false });
    const disabled = await session.tap({ node: ref }, { checks: full }).catch((e: unknown) => e);
    expect((disabled as PrismError).reason).toBe('disabled');

    setInspection({ disabled: false });
    const obscured = await session.tap({ node: ref }, { checks: full }).catch((e: unknown) => e);
    expect(obscured).toMatchObject({ reason: 'obscured', details: { obscuredBy: 'div#cover' } });
    expect((obscured as Error).message).toContain('div#cover');

    // Checks that were not requested are not applied.
    await expect(session.tap({ node: ref }, { checks: { visible: true } })).resolves.toMatchObject({
      at: { x: 60, y: 35 },
    });
    expect(transport.methods().filter((m) => m === 'Input.dispatchMouseEvent')).toHaveLength(3);
  });

  it('samples stability only when the action did not settle', async () => {
    const { session, transport, setInspection } = setup();
    const { pick } = await snapshotWith(session);
    const { ref } = pick((n) => n.testId === 'email');
    const stableMsSent = () =>
      transport.sent
        .filter((c) => c.method === 'Runtime.callFunctionOn')
        .map(
          (c) => (c.params['arguments'] as { value?: { stableMs: number } }[])[1]?.value?.stableMs,
        );

    await session.tap({ node: ref }, { checks: { stableMs: 50 } });
    await session.tap({ node: ref }, { checks: { stableMs: 50 }, settle: { maxWaitMs: 200 } });
    expect(stableMsSent()).toEqual([50, 0]);

    setInspection({ stable: false });
    const err = await session
      .tap({ node: ref }, { checks: { stableMs: 50 } })
      .catch((e: unknown) => e);
    expect((err as PrismError).reason).toBe('unstable');
  });

  it('rejects stale-node when the element is gone or shows other content (§7.2)', async () => {
    const { session, setInspection, names } = setup();
    const { pick } = await snapshotWith(session);
    const save = pick((n) => n.testId === 'save');

    setInspection({ fingerprint: { nativeType: 'button', testId: 'save', text: 'Saved!' } });
    const changed = await session.tap({ node: save.ref }).catch((e: unknown) => e);
    expect(changed).toMatchObject({
      code: 'stale-node',
      retryable: true,
      details: { expected: { text: 'Save now' }, actual: { text: 'Saved!' } },
    });

    setInspection({ fingerprint: { nativeType: 'button', testId: 'save', text: 'Save now' } });
    names.set(save.node.raw?.['backendNodeId'] as number, 'Delete');
    const renamed = await session.tap({ node: save.ref }).catch((e: unknown) => e);
    expect(renamed).toMatchObject({ code: 'stale-node', details: { actual: { name: 'Delete' } } });

    setInspection({ connected: false });
    expect(await session.tap({ node: save.ref }).catch((e: unknown) => e)).toMatchObject({
      code: 'stale-node',
    });
  });

  it('rejects stale-node when the backend node cannot be resolved', async () => {
    const { session } = setup({
      handlers: {
        'DOM.resolveNode': () => {
          throw new FakeCdpError(-32000, 'No node with given id found');
        },
      },
    });
    const { pick } = await snapshotWith(session);
    const err = await session
      .tap({ node: pick((n) => n.testId === 'save').ref })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'stale-node', details: { actual: null } });
  });

  it('rejects refs to foreign, evicted or unknown snapshots and nodes', async () => {
    const { session } = setup();
    const { snapshot } = await snapshotWith(session);
    const foreign = await session
      .tap({ node: { snapshotId: 'zzzzzzzz.s-1', nodeId: 'n1' } })
      .catch((e: unknown) => e);
    expect(foreign).toMatchObject({ code: 'stale-snapshot' });
    const unknown = await session
      .tap({ node: { snapshotId: snapshot.snapshotId, nodeId: 'n9999' } })
      .catch((e: unknown) => e);
    expect(unknown).toMatchObject({ code: 'invalid-request' });
    for (let i = 0; i < 4; i++) await session.tree();
    const evicted = await session
      .tap({ node: { snapshotId: snapshot.snapshotId, nodeId: 'n1' } })
      .catch((e: unknown) => e);
    expect(evicted).toMatchObject({ code: 'stale-snapshot' });
  });

  it('resolves css locator targets in the browser and returns the match with ancestors', async () => {
    const { session } = setup();
    await snapshotWith(session);
    const result = await session.tap({
      locator: { kind: 'css', selector: 'button[data-testid=save]' },
    });
    expect(result.match?.node.testId).toBe('save');
    expect(result.match?.ancestors.at(-1)?.nativeType).toBe('main');
  });

  it('requires exactly one locator match', async () => {
    const { session } = setup({ hits: [SAVE, 1] });
    await snapshotWith(session);
    const ambiguous = await session
      .tap({ locator: { kind: 'css', selector: 'x' } })
      .catch((e: unknown) => e);
    expect(ambiguous).toMatchObject({ code: 'ambiguous', details: { found: 2 } });
    const none = await session
      .tap({ locator: { kind: 'testId', value: 'nope' } })
      .catch((e: unknown) => e);
    expect(none).toMatchObject({ code: 'element-not-found' });
    // Matches are in document order whatever order the browser returned them in.
    const one = await session.tap({ locator: { kind: 'css', selector: 'x', nth: 1 } });
    expect(one.match?.node.testId).toBe('save');
  });

  it('leaves role, text and other locators to core (unsupported)', async () => {
    const { session } = setup();
    const err = await session
      .tap({ locator: { kind: 'role', role: 'button', name: { text: 'Save' } } })
      .catch((e: unknown) => e);
    expect(isPrismError(err, 'unsupported')).toBe(true);
  });

  it('clicks point targets directly', async () => {
    const { session, transport } = setup();
    const result = await session.tap({ point: { x: 5, y: 6 } });
    expect(result.at).toEqual({ x: 5, y: 6 });
    expect(transport.sent.filter((c) => c.method === 'Input.dispatchMouseEvent')).toHaveLength(3);
  });

  /**
   * A page with a cross-origin frame under the point whose first `notTaking` probe moves reach
   * the top document (the frame does not take input yet), as P0-27a found in Chromium.
   */
  function frameUnderPoint(notTaking: number, extra: Record<string, Handler> = {}, idleMs = 0) {
    let probes = 0;
    const evaluate: Handler = (params) => {
      const expression = String(params['expression']);
      if (expression.startsWith(`(${INPUT_PROBE_ARM_SOURCE})`)) return { result: { value: true } };
      if (expression.startsWith(`(${IDLE_SOURCE})`)) {
        return { result: { value: { settled: true, waitedMs: idleMs, animating: false } } };
      }
      if (expression === INPUT_PROBE_READ_EXPRESSION) {
        probes++;
        return { result: { value: probes <= notTaking } };
      }
      return { result: {} };
    };
    return setup({
      handlers: {
        'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
        'Runtime.evaluate': evaluate,
        ...extra,
      },
    });
  }
  const mouse = (transport: FakeTransport): string[] =>
    transport.sent
      .filter((c) => c.method === 'Input.dispatchMouseEvent')
      .map((c) => String(c.params['type']));
  /** Mouse events and probe calls in order, as `move x,y`, `press x,y`, `arm`, `read`. */
  const probeLog = (transport: FakeTransport): string[] =>
    transport.sent.flatMap((c) => {
      if (c.method === 'Input.dispatchMouseEvent') {
        const type = String(c.params['type'])
          .replace(/^mouse/, '')
          .toLowerCase();
        return [`${type} ${String(c.params['x'])},${String(c.params['y'])}`];
      }
      const expression = String(c.params['expression']);
      if (expression.startsWith(`(${INPUT_PROBE_ARM_SOURCE})`)) return ['arm'];
      if (expression === INPUT_PROBE_READ_EXPRESSION) return ['read'];
      if (expression === NEXT_FRAMES_EXPRESSION) return ['frames'];
      return [];
    });

  it('probes no frame on a point tap when none is under the point', async () => {
    const { session, transport } = setup({
      handlers: { 'Page.createIsolatedWorld': () => ({ executionContextId: 9 }) },
    });
    await session.tap({ point: { x: 5, y: 6 } });
    const arm = transport.sent.find((c) =>
      String(c.params['expression']).startsWith(`(${INPUT_PROBE_ARM_SOURCE})(5, 6)`),
    );
    expect(arm?.params['contextId']).toBe(9);
    expect(mouse(transport)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    expect(transport.methods()).not.toContain('DOM.enable');
  });

  it('never probes in the main world: without an isolated world it presses as before', async () => {
    const { session, transport } = setup({
      handlers: {
        'Page.createIsolatedWorld': () => {
          throw new FakeCdpError(-32000, 'Could not create isolated world');
        },
      },
    });
    await session.tap({ point: { x: 5, y: 6 } });
    expect(probeLog(transport)).toEqual(['moved 5,6', 'pressed 5,6', 'released 5,6']);
  });

  it('makes every probe a real movement: steps off the point before probing again', async () => {
    const { session, transport } = frameUnderPoint(1);
    await session.tap({ point: { x: 100, y: 20 } });
    expect(probeLog(transport)).toEqual([
      // The pointer is unknown: arm to find the frame, step off, arm again (the step is not
      // counted), then move to the point.
      'arm',
      'moved 99,20',
      'arm',
      'moved 100,20',
      'read',
      'frames',
      // A retry: the pointer is on the point, so it steps off before arming.
      'moved 99,20',
      'arm',
      'moved 100,20',
      'read',
      'pressed 100,20',
      'released 100,20',
    ]);
  });

  it('does not step off when the pointer is known to be elsewhere', async () => {
    const { session, transport } = frameUnderPoint(0);
    await session.tap({ point: { x: 0, y: 20 } });
    // At x = 0 the step goes right.
    expect(probeLog(transport).slice(0, 4)).toEqual(['arm', 'moved 1,20', 'arm', 'moved 0,20']);
    transport.sent.length = 0;
    await session.tap({ point: { x: 100, y: 20 } });
    expect(probeLog(transport)).toEqual([
      'arm',
      'moved 100,20',
      'read',
      'pressed 100,20',
      'released 100,20',
    ]);
  });

  it('takes the probe listener down when the move after arming fails', async () => {
    const { session, transport } = frameUnderPoint(0, {
      'Input.dispatchMouseEvent': (params) => {
        if (params['x'] === 100) throw new FakeCdpError(-32000, 'Input dispatch failed');
        return {};
      },
    });
    const err = await session.tap({ point: { x: 100, y: 20 } }).catch((e: unknown) => e);
    expect(String((err as Error).message)).toContain('Input dispatch failed');
    // The cleanup runs in the background: wait until the fake browser has answered it.
    await transport.untilAnswered((c) => c.params['expression'] === INPUT_PROBE_READ_EXPRESSION);
    const log = probeLog(transport);
    expect(log.slice(-2)).toEqual(['moved 100,20', 'read']);
    const cleanup = transport.sent.filter(
      (c) => c.params['expression'] === INPUT_PROBE_READ_EXPRESSION,
    );
    expect(cleanup.map((c) => c.params['contextId'])).toEqual([9]);
    expect(log).not.toContain('pressed 100,20');
  });

  it('takes the probe listener down when reading the probe fails', async () => {
    let reads = 0;
    const { session, transport } = frameUnderPoint(0, {
      'Runtime.evaluate': (params) => {
        const expression = String(params['expression']);
        if (expression.startsWith(`(${INPUT_PROBE_ARM_SOURCE})`)) {
          return { result: { value: true } };
        }
        if (expression === INPUT_PROBE_READ_EXPRESSION && ++reads === 1) {
          throw new FakeCdpError(-32000, 'Probe read failed');
        }
        return { result: {} };
      },
    });
    const err = await session.tap({ point: { x: 100, y: 20 } }).catch((e: unknown) => e);
    expect(String((err as Error).message)).toContain('Probe read failed');
    // The cleanup (the second read) runs in the background: wait until the fake browser has
    // answered it, not for a timer, which can fire before the fake answers.
    await transport.untilAnswered((c) => c.params['expression'] === INPUT_PROBE_READ_EXPRESSION, 2);
    expect(reads).toBe(2);
    expect(probeLog(transport).slice(-2)).toEqual(['read', 'read']);
    expect(mouse(transport)).not.toContain('mousePressed');
  });

  it('waits until the cross-origin frame under a point takes input, then presses (P0-27a)', async () => {
    const { session, transport } = frameUnderPoint(2);
    const result = await session.tap({ point: { x: 100, y: 20 } });
    expect(result.at).toEqual({ x: 100, y: 20 });
    // Three probes (two reached the top document), each a step off the point and a move onto
    // it, then the press without another move.
    expect(mouse(transport)).toEqual([
      'mouseMoved',
      'mouseMoved',
      'mouseMoved',
      'mouseMoved',
      'mouseMoved',
      'mouseMoved',
      'mousePressed',
      'mouseReleased',
    ]);
    const waits = transport.sent.filter((c) => c.params['expression'] === NEXT_FRAMES_EXPRESSION);
    expect(waits).toHaveLength(2);
    // The probe runs in the isolated world, never on the DOM agent: two arms and a read for
    // the first probe, an arm and a read for each retry, and the two waits.
    const probes = transport.sent.filter(
      (c) => c.method === 'Runtime.evaluate' && c.params['contextId'] === 9,
    );
    expect(probes).toHaveLength(9);
    expect(transport.methods()).not.toContain('DOM.enable');
  });

  it('fails as unstable, never pressing, when the frame does not take input within 1 s', async () => {
    const { session, transport } = frameUnderPoint(Number.POSITIVE_INFINITY);
    const started = performance.now();
    const err = await session.tap({ point: { x: 100, y: 20 } }).catch((e: unknown) => e);
    expect(performance.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(err).toMatchObject({
      code: 'not-interactable',
      reason: 'unstable',
      retryable: true,
      details: { frame: 'not-taking-input', point: { x: 100, y: 20 } },
    });
    expect(mouse(transport)).not.toContain('mousePressed');
  });

  it('waits for input readiness only as long as the action settle left (§9.1)', async () => {
    const { session, transport } = frameUnderPoint(Number.POSITIVE_INFINITY, {}, 30);
    const started = performance.now();
    const err = await session
      .tap({ point: { x: 100, y: 20 } }, { settle: { maxWaitMs: 80, quietMs: 10 } })
      .catch((e: unknown) => e);
    // The idle wait reported 30 ms of the 80, so readiness had 50 ms (and the fake idle wait
    // itself took no time).
    expect(performance.now() - started).toBeLessThan(500);
    expect(err).toMatchObject({ code: 'not-interactable', reason: 'unstable' });
    expect(String((err as Error).message)).toContain('waited 50 ms');
    expect(mouse(transport)).not.toContain('mousePressed');
  });

  it('probes once even when settle left no time, and presses when the frame is ready', async () => {
    const { session, transport } = frameUnderPoint(0, {}, 200);
    const result = await session.tap(
      { point: { x: 100, y: 20 } },
      { settle: { maxWaitMs: 200, quietMs: 10 } },
    );
    expect(result.idle).toMatchObject({ settled: true, waitedMs: 200 });
    expect(mouse(transport)).toEqual(['mouseMoved', 'mouseMoved', 'mousePressed', 'mouseReleased']);
  });

  it('turns a navigation during the probe of a node tap into stale-node', async () => {
    let lost = false;
    const { session, transport, setInspection } = frameUnderPoint(0, {
      'Input.dispatchMouseEvent': () => {
        if (!lost) {
          lost = true;
          throw new FakeCdpError(-32000, 'Execution context was destroyed.');
        }
        return {};
      },
    });
    const { pick } = await snapshotWith(session);
    const { ref } = pick((n) => n.testId === 'email');
    setInspection({ remoteFrame: true });
    const err = await session.tap({ node: ref }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'stale-node', retryable: true });
    expect(mouse(transport)).not.toContain('mousePressed');
  });

  it('probes the new document when the page navigates during the probe', async () => {
    let lost = false;
    const { session, transport } = frameUnderPoint(0, {
      'Input.dispatchMouseEvent': () => {
        if (!lost) {
          lost = true;
          throw new FakeCdpError(-32000, 'Execution context was destroyed.');
        }
        return {};
      },
    });
    await session.tap({ point: { x: 100, y: 20 } });
    expect(transport.methods().filter((m) => m === 'Page.createIsolatedWorld')).toHaveLength(2);
    // The first step off failed with the old document; the new one gets a full probe.
    expect(probeLog(transport)).toEqual([
      'arm',
      'moved 99,20',
      'arm',
      'moved 99,20',
      'arm',
      'moved 100,20',
      'read',
      'pressed 100,20',
      'released 100,20',
    ]);
  });

  it('fails as unstable when the page keeps navigating past the readiness budget', async () => {
    const { session, transport } = frameUnderPoint(0, {
      'Input.dispatchMouseEvent': () => {
        throw new FakeCdpError(-32000, 'Execution context was destroyed.');
      },
    });
    const started = performance.now();
    const err = await session
      .tap({ point: { x: 100, y: 20 } }, { settle: { maxWaitMs: 100, quietMs: 10 } })
      .catch((e: unknown) => e);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(2_000);
    expect(err).toMatchObject({
      code: 'not-interactable',
      reason: 'unstable',
      retryable: true,
      details: { frame: 'not-taking-input', point: { x: 100, y: 20 } },
    });
    expect(String((err as Error).message)).toContain('kept navigating');
    expect(mouse(transport)).not.toContain('mousePressed');
  });

  it('checks input readiness on a node tap only when a cross-origin frame is at the click point', async () => {
    const { session, transport, setInspection } = frameUnderPoint(1);
    const { pick } = await snapshotWith(session);
    const { ref } = pick((n) => n.testId === 'email');
    await session.tap({ node: ref });
    expect(mouse(transport)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    expect(transport.sent.some((c) => c.params['expression'] === INPUT_PROBE_READ_EXPRESSION)).toBe(
      false,
    );
    setInspection({ remoteFrame: true });
    transport.sent.length = 0;
    await session.tap({ node: ref });
    // The pointer is still on the click point: step off, then probe (not ready), then a retry.
    expect(mouse(transport)).toEqual([
      'mouseMoved',
      'mouseMoved',
      'mouseMoved',
      'mouseMoved',
      'mousePressed',
      'mouseReleased',
    ]);
  });

  it('rejects checks.within, which only hybrid apps use', async () => {
    const { session } = setup();
    const err = await session
      .tap({ point: { x: 1, y: 1 } }, { checks: { within: { snapshotId: 'a.s-1', nodeId: 'n1' } } })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'unsupported', details: { param: 'checks.within' } });
  });
});

describe('ChromiumSession.find', () => {
  it('maps browser query results to snapshot nodes', async () => {
    const { session } = setup();
    const result = await session.find({ kind: 'css', selector: 'button' }, { ancestors: true });
    expect(result.total).toBe(1);
    expect(result.matches[0]?.node).toMatchObject({ testId: 'save', childCount: 1 });
    expect(result.matches[0]?.ancestors?.[0]?.role).toBe('document');
  });

  it('reports an invalid selector as invalid-request', async () => {
    const { session } = setup({
      handlers: {
        'Runtime.callFunctionOn': () => ({
          result: {},
          exceptionDetails: {
            exception: { description: "SyntaxError: '##' is not a valid selector.\n    at x" },
          },
        }),
      },
    });
    const err = await session.find({ kind: 'css', selector: '##' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid-request' });
    expect((err as Error).message).toContain('not a valid selector');
  });

  it('reports an invalid xpath as invalid-request', async () => {
    const { session } = setup({
      handlers: {
        'Runtime.callFunctionOn': () => ({
          result: {},
          exceptionDetails: {
            exception: { description: "SyntaxError: '//[' is not a valid XPath expression." },
          },
        }),
      },
    });
    const err = await session.find({ kind: 'xpath', expr: '//[' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid-request' });
    expect((err as Error).message).toContain('not a valid XPath');
  });

  it('finds by testId on the snapshot', async () => {
    const { session } = setup();
    const result = await session.find({ kind: 'testId', value: 'shadow-btn' });
    expect(result.matches.map((m) => m.node.name)).toEqual(['In shadow']);
  });
});

describe('ChromiumSession.type', () => {
  it('focuses the target, replaces the selection and types key by key', async () => {
    const { session, transport } = setup();
    const { pick } = await snapshotWith(session);
    const { ref } = pick((n) => n.testId === 'email');
    const result = await session.type?.({ node: ref }, 'hi', { mode: 'replace' });
    expect(result?.method).toBe('keys');
    expect(result?.at).toEqual({ x: 60, y: 35 });
    const keys = transport.sent
      .filter((c) => c.method === 'Input.dispatchKeyEvent')
      .map((c) => `${String(c.params['type'])}:${String(c.params['key'])}`);
    expect(keys).toEqual([
      'rawKeyDown:Backspace',
      'keyUp:Backspace',
      'keyDown:h',
      'keyUp:h',
      'keyDown:i',
      'keyUp:i',
    ]);
    const prepare = transport.sent.filter((c) => c.method === 'Runtime.callFunctionOn').at(-1);
    expect((prepare?.params['arguments'] as { value: string }[])[0]?.value).toBe('replace');
  });

  it('types into the focused element without a target', async () => {
    const { session, transport } = setup();
    await session.type?.(undefined, 'a');
    expect(transport.methods()).not.toContain('Input.dispatchMouseEvent');
    expect(transport.methods().filter((m) => m === 'Input.dispatchKeyEvent')).toHaveLength(2);
  });

  it('asks the inspection for the text field when typing, and only then', async () => {
    const { session, transport } = setup();
    const { pick } = await snapshotWith(session);
    const { ref } = pick((n) => n.testId === 'email');
    const inspections = () =>
      transport.sent
        .filter(
          (c) =>
            c.method === 'Runtime.callFunctionOn' &&
            String(c.params['functionDeclaration']).includes('elementFromPoint'),
        )
        .map((c) => (c.params['arguments'] as { value?: { typing?: boolean } }[])[1]?.value);
    await session.type?.({ node: ref }, 'a');
    expect(inspections().at(-1)?.typing).toBe(true);
    await session.tap({ node: ref });
    expect(inspections().at(-1)?.typing).toBe(false);
  });

  it('refuses a target that is not a text field before clicking (not-editable, final)', async () => {
    // Off-screen too: not-editable comes before the §9.2 checks.
    const { session, transport } = setup({ inspection: { textField: null, offScreen: true } });
    const { pick } = await snapshotWith(session);
    const { ref, node } = pick((n) => n.testId === 'save');
    const err = await session
      .type?.({ node: ref }, 'a', { checks: { onScreen: true, enabled: true } })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'not-interactable',
      reason: 'not-editable',
      retryable: false,
      details: {
        reason: 'not-editable',
        found: { role: 'button', nativeType: 'button', name: node.name },
      },
    });
    expect((err as PrismError).details).not.toHaveProperty('notEditable');
    expect((err as Error).message).toContain(`button "${node.name ?? ''}"`);
    expect(transport.methods()).not.toContain('Input.dispatchMouseEvent');
    expect(transport.methods()).not.toContain('Input.dispatchKeyEvent');
  });

  it('reports a read-only target as disabled with readOnly, at its place in §9.2', async () => {
    const { session, transport, setInspection } = setup({
      inspection: { textField: { readOnly: true } },
    });
    const { pick } = await snapshotWith(session);
    const { ref } = pick((n) => n.testId === 'email');
    // Without `enabled` in the checks: typing always needs an editable field.
    const err = await session.type?.({ node: ref }, 'a').catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'not-interactable',
      reason: 'disabled',
      retryable: true,
      details: { readOnly: true },
    });
    expect((err as Error).message).toContain('read-only');
    expect(transport.methods()).not.toContain('Input.dispatchMouseEvent');
    // off-screen comes first in the precedence list.
    setInspection({ offScreen: true });
    const offScreen = await session
      .type?.({ node: ref }, 'a', { checks: { onScreen: true } })
      .catch((e: unknown) => e);
    expect(offScreen).toMatchObject({ reason: 'off-screen' });
    // Disabled wins over read-only, and says disabled.
    setInspection({ offScreen: false, disabled: true });
    const disabled = await session.type?.({ node: ref }, 'a').catch((e: unknown) => e);
    expect(disabled).toMatchObject({ reason: 'disabled', retryable: true });
    expect((disabled as PrismError).details).not.toHaveProperty('readOnly');
    expect((disabled as Error).message).toContain('is disabled');
  });

  it('names the focused element when it is not a text field (not-editable, final)', async () => {
    const { session, transport } = setup({
      handlers: {
        'Runtime.callFunctionOn': () => ({
          result: {
            value: { status: 'not-editable', selected: false, what: 'input[type=checkbox]' },
          },
        }),
        'Runtime.evaluate': (params) =>
          params['expression'] === FOCUSED_ELEMENT_EXPRESSION
            ? { result: { objectId: 'focused' } }
            : { result: { objectId: 'doc' } },
        'DOM.describeNode': () => ({
          node: {
            backendNodeId: 777,
            localName: 'input',
            attributes: ['type', 'checkbox', 'aria-label', 'Agree'],
          },
        }),
        'Accessibility.getPartialAXTree': () => ({
          nodes: [
            {
              nodeId: '9',
              ignored: false,
              backendDOMNodeId: 777,
              role: { value: 'checkbox' },
              name: { value: 'Agree' },
            },
          ],
        }),
      },
    });
    const err = await session.type?.(undefined, 'a').catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'not-interactable',
      reason: 'not-editable',
      retryable: false,
      details: { found: { role: 'checkbox', nativeType: 'input', name: 'Agree' } },
    });
    expect((err as PrismError).details).not.toHaveProperty('notEditable');
    expect((err as Error).message).toContain('checkbox "Agree"');
    expect(transport.methods()).not.toContain('Input.dispatchKeyEvent');
  });

  it('masks URLs in the focused element’s name (§11 rule 9)', async () => {
    const { session } = setup({
      handlers: {
        'Runtime.callFunctionOn': () => ({
          result: { value: { status: 'not-editable', selected: false, what: 'a' } },
        }),
        'Runtime.evaluate': (params) =>
          params['expression'] === FOCUSED_ELEMENT_EXPRESSION
            ? { result: { objectId: 'focused' } }
            : { result: { objectId: 'doc' } },
        'DOM.describeNode': () => ({ node: { backendNodeId: 5, localName: 'a', attributes: [] } }),
        'Accessibility.getPartialAXTree': () => ({
          nodes: [
            {
              nodeId: '1',
              ignored: false,
              backendDOMNodeId: 5,
              role: { value: 'link' },
              name: { value: 'Reset at https://ada:pw@shop.test/r?token=t0k' },
            },
          ],
        }),
      },
    });
    const err = await session.type?.(undefined, 'a').catch((e: unknown) => e);
    expect(err).toMatchObject({
      reason: 'not-editable',
      details: { found: { role: 'link', name: 'Reset at https://***@shop.test/r?token=***' } },
    });
    expect((err as Error).message).not.toMatch(/pw@|t0k/);
  });

  it('answers unsupported when focus is inside a closed shadow root', async () => {
    const { session, transport } = setup({
      handlers: {
        'Runtime.callFunctionOn': () => ({
          result: { value: { status: 'not-editable', selected: false, what: 'x-field' } },
        }),
        'Runtime.evaluate': (params) =>
          params['expression'] === FOCUSED_ELEMENT_EXPRESSION
            ? { result: { objectId: 'focused' } }
            : { result: { objectId: 'doc' } },
        'DOM.describeNode': () => ({
          node: {
            backendNodeId: 6,
            localName: 'x-field',
            attributes: [],
            shadowRoots: [{ shadowRootType: 'closed' }],
          },
        }),
      },
    });
    const err = await session.type?.(undefined, 'a').catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'unsupported',
      retryable: false,
      details: { feature: 'closed-shadow-root' },
    });
    const describe = transport.sent.find((c) => c.method === 'DOM.describeNode');
    expect(describe?.params).toMatchObject({ pierce: true });
  });

  it('falls back to the tag when the focused element cannot be read any more', async () => {
    for (const [what, role, nativeType] of [
      ['button', 'button', 'button'],
      ['input[type=checkbox]', 'checkbox', 'input'],
    ] as const) {
      const { session } = setup({
        handlers: {
          'Runtime.callFunctionOn': () => ({
            result: { value: { status: 'not-editable', selected: false, what } },
          }),
          'Runtime.evaluate': (params) =>
            params['expression'] === FOCUSED_ELEMENT_EXPRESSION
              ? { result: { type: 'object', subtype: 'null', value: null } }
              : { result: { objectId: 'doc' } },
        },
      });
      const err = await session.type?.(undefined, 'a').catch((e: unknown) => e);
      expect(err).toMatchObject({
        reason: 'not-editable',
        retryable: false,
        details: { found: { role, nativeType, name: null } },
      });
    }
  });

  it('reports a disabled or read-only focused field as retryable disabled', async () => {
    const answer = (value: Record<string, unknown>) =>
      setup({
        handlers: { 'Runtime.callFunctionOn': () => ({ result: { value } }) },
      }).session.type?.(undefined, 'a');
    const readOnly = await answer({
      status: 'disabled',
      readOnly: true,
      selected: false,
      what: 'textarea',
    }).catch((e: unknown) => e);
    expect(readOnly).toMatchObject({
      code: 'not-interactable',
      reason: 'disabled',
      retryable: true,
      details: { readOnly: true },
    });
    expect((readOnly as Error).message).toContain('read-only');
    const disabled = await answer({
      status: 'disabled',
      readOnly: false,
      selected: false,
      what: 'input',
    }).catch((e: unknown) => e);
    expect(disabled).toMatchObject({ reason: 'disabled', retryable: true });
    expect((disabled as PrismError).details).not.toHaveProperty('readOnly');
  });

  it('answers retryable element-not-found with focused: null when nothing has focus', async () => {
    const { session, transport } = setup({
      handlers: {
        'Runtime.callFunctionOn': () => ({
          result: { value: { status: 'nothing-focused', selected: false, what: null } },
        }),
      },
    });
    const err = await session.type?.(undefined, 'a').catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'element-not-found',
      retryable: true,
      details: { focused: null },
    });
    expect((err as PrismError).details).not.toHaveProperty('locator');
    expect(transport.methods()).not.toContain('Input.dispatchKeyEvent');
  });

  it('refuses focus in a cross-origin frame as unsupported', async () => {
    const { session, transport } = setup({
      handlers: {
        'Runtime.callFunctionOn': () => ({
          result: { value: { status: 'cross-origin-frame', selected: false, what: 'iframe' } },
        }),
      },
    });
    const err = await session.type?.(undefined, 'a').catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'unsupported',
      retryable: false,
      details: { feature: 'cross-origin-frame' },
    });
    expect(transport.methods()).not.toContain('Input.dispatchKeyEvent');
  });
});

describe('keyForChar', () => {
  it('maps letters, digits, space, newline and others', () => {
    expect(keyForChar('a')).toEqual({ key: 'a', code: 'KeyA', keyCode: 65, text: 'a' });
    expect(keyForChar('Z')).toEqual({ key: 'Z', code: 'KeyZ', keyCode: 90, text: 'Z' });
    expect(keyForChar('7')).toMatchObject({ code: 'Digit7', keyCode: 55 });
    expect(keyForChar(' ')).toMatchObject({ code: 'Space', keyCode: 32 });
    expect(keyForChar('\n')).toMatchObject({ key: 'Enter', text: '\r' });
    expect(keyForChar('@')).toEqual({ key: '@', code: '', keyCode: 0, text: '@' });
  });
});

describe('ChromiumSession.pressKey', () => {
  it('presses named keys and refuses device keys', async () => {
    const { session, transport } = setup();
    await session.pressKey?.('enter');
    expect(transport.sent.find((c) => c.method === 'Input.dispatchKeyEvent')?.params).toMatchObject(
      {
        type: 'keyDown',
        key: 'Enter',
        windowsVirtualKeyCode: 13,
      },
    );
    await expect(session.pressKey?.('volumeUp')).rejects.toMatchObject({ code: 'unsupported' });
    await expect(session.pressKey?.({ androidKeyCode: 4 })).rejects.toMatchObject({
      code: 'unsupported',
    });
  });
});

describe('ChromiumSession.navigate', () => {
  it('waits for the load event of its own navigation', async () => {
    const transport = setup({
      handlers: {
        'Page.navigate': () => {
          setTimeout(() => {
            transport.transport.emit(
              'Page.lifecycleEvent',
              { name: 'load', loaderId: 'OTHER' },
              'S1',
            );
            transport.transport.emit('Page.lifecycleEvent', { name: 'load', loaderId: 'L1' }, 'S2');
          }, 1);
          setTimeout(() => {
            transport.transport.emit('Page.lifecycleEvent', { name: 'load', loaderId: 'L1' }, 'S1');
          }, 15);
          return { frameId: 'F', loaderId: 'L1' };
        },
      },
    });
    const started = Date.now();
    await transport.session.navigate?.('https://example.test/');
    expect(Date.now() - started).toBeGreaterThanOrEqual(10);
  });

  it('returns at once for same-document navigation', async () => {
    const { session } = setup({ handlers: { 'Page.navigate': () => ({ frameId: 'F' }) } });
    await expect(session.navigate?.('#top')).resolves.toBeUndefined();
  });

  it('reports network failures as navigation-failed (final) with the browser’s reason', async () => {
    for (const errorText of [
      'net::ERR_CONNECTION_REFUSED',
      'net::ERR_NAME_NOT_RESOLVED',
      'net::ERR_CERT_AUTHORITY_INVALID',
    ]) {
      const { session } = setup({
        handlers: { 'Page.navigate': () => ({ frameId: 'F', loaderId: 'L1', errorText }) },
      });
      const err = await session.navigate?.('https://shop.test/').catch((e: unknown) => e);
      expect(err).toMatchObject({
        code: 'navigation-failed',
        retryable: false,
        details: { url: 'https://shop.test/', errorText },
      });
      expect((err as Error).message).toContain(errorText);
      expect((err as Error).message).toContain('server is running');
    }
  });

  it('masks userinfo and secret parameters in the message and details (§11 rule 9)', async () => {
    const { session } = setup({
      handlers: {
        'Page.navigate': () => ({ frameId: 'F', errorText: 'net::ERR_CONNECTION_REFUSED' }),
      },
    });
    const err = await session
      .navigate?.('https://ada:s3cret@shop.test/login?next=/cart&token=abc123#access_token=xyz')
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'navigation-failed',
      details: { url: 'https://***@shop.test/login?next=/cart&token=***#access_token=***' },
    });
    const text = `${(err as Error).message} ${JSON.stringify((err as PrismError).details)}`;
    expect(text).not.toMatch(/s3cret|abc123|xyz/);
    expect((err as Error).message).toContain('https://***@shop.test/login?next=/cart&token=***');

    const invalid = setup({
      handlers: {
        'Page.navigate': () => {
          throw new FakeCdpError(-32000, 'Cannot navigate to invalid URL');
        },
      },
    });
    const bad = await invalid.session
      .navigate?.('http://ada:pw@exa mple/?apiKey=k1')
      .catch((e: unknown) => e);
    expect(bad).toMatchObject({
      code: 'invalid-request',
      details: { url: 'http://***@exa mple/?apiKey=***' },
    });
    expect((bad as Error).message).not.toMatch(/pw@|k1/);
  });

  it('reports bad URLs, unsafe ports and unsupported schemes as invalid-request', async () => {
    for (const [url, errorText] of [
      ['http://127.0.0.1:1/', 'net::ERR_UNSAFE_PORT'],
      ['chrome://bad', 'net::ERR_INVALID_URL'],
      ['chrome://bad', 'net::ERR_DISALLOWED_URL_SCHEME'],
    ] as const) {
      const { session } = setup({
        handlers: { 'Page.navigate': () => ({ frameId: 'F', errorText }) },
      });
      await expect(session.navigate?.(url)).rejects.toMatchObject({
        code: 'invalid-request',
        retryable: false,
        details: { url, errorText },
      });
    }
    // Schemes a page does not load are refused before anything reaches the browser:
    // `javascript:` would run in the page and `mailto:` could open another app.
    for (const [url, scheme] of [
      ['foo://x', 'foo'],
      ['mailto:ada@example.com', 'mailto'],
      ['JavaScript:alert(1)', 'javascript'],
      ['localhost:3000/', 'localhost'],
    ] as const) {
      const { session, transport } = setup();
      const err = await session.navigate?.(url).catch((e: unknown) => e);
      expect(err).toMatchObject({
        code: 'invalid-request',
        retryable: false,
        details: { url, scheme },
      });
      expect(transport.methods()).toEqual([]);
    }
    const invalid = setup({
      handlers: {
        'Page.navigate': () => {
          throw new FakeCdpError(-32000, 'Cannot navigate to invalid URL');
        },
      },
    });
    await expect(invalid.session.navigate?.('not a url')).rejects.toMatchObject({
      code: 'invalid-request',
    });
  });

  it('succeeds at once for a download and for a 204/205 response (net::ERR_ABORTED)', async () => {
    const download = setup({
      handlers: {
        'Page.navigate': () => ({
          frameId: 'F',
          loaderId: 'L1',
          errorText: 'net::ERR_ABORTED',
          isDownload: true,
        }),
      },
    });
    await expect(download.session.navigate?.('https://shop.test/report.csv')).resolves.toBe(
      undefined,
    );
    for (const status of [204, 205]) {
      const noContent = setup();
      noContent.transport.handlers['Page.navigate'] = () => {
        // The main document's response arrives before Page.navigate answers.
        noContent.transport.emit(
          'Network.responseReceived',
          { type: 'Document', loaderId: 'L2', frameId: 'F', response: { status } },
          'S1',
        );
        return { frameId: 'F', loaderId: 'L2', errorText: 'net::ERR_ABORTED', isDownload: false };
      };
      await expect(noContent.session.navigate?.('https://shop.test/ping')).resolves.toBe(undefined);
      const methods = noContent.transport.methods();
      expect(methods.indexOf('Network.enable')).toBeLessThan(methods.indexOf('Page.navigate'));
      expect(methods.indexOf('Network.disable')).toBeGreaterThan(methods.indexOf('Page.navigate'));
    }
  });

  it('treats an abort without a 204/205 or a download as navigation-failed', async () => {
    const { session, transport } = setup();
    transport.handlers['Page.navigate'] = () => {
      // A response of another loader, and another session's, do not count.
      transport.emit(
        'Network.responseReceived',
        { type: 'Document', loaderId: 'OTHER', response: { status: 204 } },
        'S1',
      );
      transport.emit(
        'Network.responseReceived',
        { type: 'Document', loaderId: 'L3', response: { status: 204 } },
        'S2',
      );
      return { frameId: 'F', loaderId: 'L3', errorText: 'net::ERR_ABORTED', isDownload: false };
    };
    await expect(session.navigate?.('https://shop.test/')).rejects.toMatchObject({
      code: 'navigation-failed',
      details: { errorText: 'net::ERR_ABORTED' },
    });
  });

  describe('diagnoses net::ERR_ABORTED by the browser’s network service (P0-27d)', () => {
    /** Answers SystemInfo.getProcessInfo with a network service of the PIDs given, in turn. */
    function serviceProcesses(transport: FakeTransport, pids: (number | undefined)[]): void {
      let call = 0;
      transport.handlers['SystemInfo.getProcessInfo'] = (_params, sessionId) => {
        // A browser-level command, not one of the page's session.
        expect(sessionId).toBeUndefined();
        const pid = pids[Math.min(call++, pids.length - 1)];
        return {
          processInfo: [
            { type: 'browser', id: 1, cpuTime: 0 },
            { type: 'renderer', id: 2, cpuTime: 0 },
            ...(pid === undefined
              ? []
              : [{ type: 'network.mojom.NetworkService', id: pid, cpuTime: 0 }]),
          ],
        };
      };
    }

    const aborted = () => ({
      frameId: 'F',
      loaderId: 'L1',
      errorText: 'net::ERR_ABORTED',
      isDownload: false,
    });

    /** The commands navigate sent to the network, the page and SystemInfo, in order. */
    const navigateMethods = (transport: FakeTransport): string[] =>
      transport.methods().filter((m) => /^(Network\.|Page\.navigate|SystemInfo\.)/.test(m));

    it('fails at once, naming the restart, when the service was replaced', async () => {
      const { session, transport } = setup();
      serviceProcesses(transport, [100, 200]);
      transport.handlers['Page.navigate'] = aborted;
      const err = await session
        .navigate?.('https://ada:pw@shop.test/?token=t1')
        .catch((e: unknown) => e);
      expect(err).toMatchObject({
        code: 'navigation-failed',
        retryable: false,
        details: {
          url: 'https://***@shop.test/?token=***',
          errorText: 'net::ERR_ABORTED',
          networkService: 'restarted',
        },
      });
      const message = (err as Error).message;
      expect(message).toContain(
        "Chrome's network service was replaced around this navigation (pid 100 → 200)",
      );
      // The §6.3 hint stays: the note is appended to it.
      expect(message).toContain('Check that the server is running and that the base URL is right');
      expect(message).not.toMatch(/pw|t1/);
      // One request only, and the service read before (alongside Network.enable) and after.
      expect(navigateMethods(transport)).toEqual([
        'Network.enable',
        'SystemInfo.getProcessInfo',
        'Page.navigate',
        'Network.disable',
        'SystemInfo.getProcessInfo',
      ]);
    });

    it('counts a service that is gone, its successor not started yet, as restarted', async () => {
      const { session, transport } = setup();
      serviceProcesses(transport, [100, undefined]);
      transport.handlers['Page.navigate'] = aborted;
      const err = await session.navigate?.('https://shop.test/').catch((e: unknown) => e);
      expect(err).toMatchObject({
        code: 'navigation-failed',
        details: { networkService: 'restarted' },
      });
      expect((err as Error).message).toContain('(pid 100 → none yet)');
      expect(transport.methods().filter((m) => m === 'Page.navigate')).toHaveLength(1);
    });

    it('says no restart was seen, not that none happened, when the pid is unchanged', async () => {
      const { session, transport } = setup();
      serviceProcesses(transport, [100]);
      transport.handlers['Page.navigate'] = aborted;
      const err = await session.navigate?.('https://shop.test/').catch((e: unknown) => e);
      expect(err).toMatchObject({
        code: 'navigation-failed',
        retryable: false,
        details: { networkService: 'unchanged' },
      });
      const message = (err as Error).message;
      expect(message).toContain('No network service restart was seen (pid 100)');
      expect(message).toContain('server is running');
      expect(message).not.toMatch(/did not restart|restarted/);
      expect(transport.methods().filter((m) => m === 'Page.navigate')).toHaveLength(1);
    });

    it('reports unknown when the browser does not report its network service', async () => {
      for (const report of [
        // In-process network service: processes listed, none of them the service.
        () => ({ processInfo: [{ type: 'browser', id: 1, cpuTime: 0 }] }),
        // No SystemInfo domain.
        () => {
          throw new FakeCdpError(-32601, "'SystemInfo.getProcessInfo' wasn't found");
        },
      ]) {
        const { session, transport } = setup();
        transport.handlers['SystemInfo.getProcessInfo'] = report;
        transport.handlers['Page.navigate'] = aborted;
        const err = await session.navigate?.('https://shop.test/').catch((e: unknown) => e);
        expect(err).toMatchObject({
          code: 'navigation-failed',
          retryable: false,
          details: { errorText: 'net::ERR_ABORTED', networkService: 'unknown' },
        });
        const message = (err as Error).message;
        expect(message).toContain('server is running');
        expect(message).not.toContain('network service');
        expect(transport.methods().filter((m) => m === 'Page.navigate')).toHaveLength(1);
        // Asked once, before the load; an unknown service is not asked about again.
        expect(transport.methods().filter((m) => m === 'SystemInfo.getProcessInfo')).toHaveLength(
          1,
        );
      }
    });

    it('does not diagnose other failures, whatever the service did', async () => {
      const { session, transport } = setup();
      serviceProcesses(transport, [100, 200]);
      transport.handlers['Page.navigate'] = () => ({
        frameId: 'F',
        loaderId: 'L1',
        errorText: 'net::ERR_CONNECTION_REFUSED',
      });
      const err = await session.navigate?.('https://shop.test/').catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'navigation-failed' });
      expect((err as PrismError).details).not.toHaveProperty('networkService');
      expect((err as Error).message).not.toContain('network service');
      expect(transport.methods().filter((m) => m === 'SystemInfo.getProcessInfo')).toHaveLength(1);
    });

    it('does not diagnose a download, a 204/205 or a same-document navigation', async () => {
      const download = setup();
      serviceProcesses(download.transport, [100, 200]);
      download.transport.handlers['Page.navigate'] = () => ({ ...aborted(), isDownload: true });
      await expect(download.session.navigate?.('https://shop.test/report.csv')).resolves.toBe(
        undefined,
      );
      for (const status of [204, 205]) {
        const noContent = setup();
        serviceProcesses(noContent.transport, [100, 200]);
        noContent.transport.handlers['Page.navigate'] = () => {
          noContent.transport.emit(
            'Network.responseReceived',
            { type: 'Document', loaderId: 'L1', frameId: 'F', response: { status } },
            'S1',
          );
          return aborted();
        };
        await expect(noContent.session.navigate?.('https://shop.test/ping')).resolves.toBe(
          undefined,
        );
        expect(
          noContent.transport.methods().filter((m) => m === 'SystemInfo.getProcessInfo'),
        ).toHaveLength(1);
      }
      const sameDocument = setup();
      serviceProcesses(sameDocument.transport, [100, 200]);
      sameDocument.transport.handlers['Page.navigate'] = () => ({ frameId: 'F' });
      await expect(sameDocument.session.navigate?.('#top')).resolves.toBeUndefined();
      for (const { transport } of [download, sameDocument]) {
        expect(transport.methods().filter((m) => m === 'SystemInfo.getProcessInfo')).toHaveLength(
          1,
        );
        expect(transport.methods().filter((m) => m === 'Page.navigate')).toHaveLength(1);
      }
    });

    it('compares the service before and after', () => {
      expect(networkServiceSeen(100, 200)).toBe('restarted');
      expect(networkServiceSeen(100, null)).toBe('restarted');
      expect(networkServiceSeen(100, 100)).toBe('unchanged');
      expect(networkServiceSeen(100, undefined)).toBe('unknown');
      expect(networkServiceSeen(null, 200)).toBe('unknown');
      expect(networkServiceSeen(undefined, undefined)).toBe('unknown');
    });

    it('reads the network service process from SystemInfo.getProcessInfo', () => {
      expect(
        networkServicePid({
          processInfo: [
            { type: 'browser', id: 1, cpuTime: 0 },
            { type: 'network.mojom.NetworkService', id: 42, cpuTime: 0 },
          ],
        }),
      ).toBe(42);
      expect(networkServicePid({ processInfo: [{ type: 'utility', id: 7 }] })).toBeNull();
      expect(networkServicePid({ processInfo: [] })).toBeNull();
      expect(networkServicePid({})).toBeUndefined();
      expect(networkServicePid(undefined)).toBeUndefined();
      expect(
        networkServicePid({ processInfo: [{ type: 'network.mojom.NetworkService', id: '42' }] }),
      ).toBeNull();
    });
  });

  it('waits for the page of an HTTP error status without a body, which is a success', async () => {
    const { session, transport } = setup();
    transport.handlers['Page.navigate'] = () => {
      setTimeout(
        () => transport.emit('Page.lifecycleEvent', { name: 'load', loaderId: 'L4' }, 'S1'),
        5,
      );
      return { frameId: 'F', loaderId: 'L4', errorText: 'net::ERR_HTTP_RESPONSE_CODE_FAILURE' };
    };
    await expect(session.navigate?.('https://shop.test/missing')).resolves.toBeUndefined();
  });

  /**
   * Holds `Network.disable`, starts `navigate`, waits (on event-loop turns, no sleeps) until the
   * command was sent, and reports whether navigate settled before and after its answer.
   */
  async function settlesOnlyAfterDisable(
    navigateResult: (transport: FakeTransport) => Handler,
  ): Promise<{ before: boolean; after: boolean }> {
    const { session, transport } = setup();
    transport.handlers['Page.navigate'] = navigateResult(transport);
    transport.held.add('Network.disable');
    let settled = false;
    const pending = session
      .navigate?.('https://shop.test/')
      .catch(() => undefined)
      .then(() => {
        settled = true;
      });
    const turn = () => new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 100 && !transport.methods().includes('Network.disable'); i++) await turn();
    // Everything else navigate waits for has happened; give it a few more turns to settle.
    // A fixed count is acceptable here: nothing in this test waits on a timer or real I/O
    // (the fake transport answers in microtasks, and each setImmediate turn drains them all),
    // so the code after the disable is reached in a few turns, not after some amount of time.
    // Ten is several times that. It can only err one way: if navigate needed more turns to
    // resolve wrongly, `before` would read false and the test would pass without catching it;
    // it cannot fail a correct driver. With this count the test failed on the driver before
    // the P0-27 fix (PR #35), which resolved without waiting for the disable.
    for (let i = 0; i < 10; i++) await turn();
    const before = settled;
    const disable = transport.sent.find((c) => c.method === 'Network.disable');
    if (disable !== undefined) await transport.answer(disable);
    await pending;
    return { before, after: settled };
  }

  it('settles only once Chrome has answered Network.disable, on every path (P0-27)', async () => {
    // Until that answer the domain is still on: a page that fetches while it loads would
    // report request events to the caller after navigate returned.
    const paths: Record<string, (transport: FakeTransport) => Handler> = {
      // The load event comes before the answer, so only the disable is left to wait for.
      loads: (transport) => () => {
        transport.emit('Page.lifecycleEvent', { name: 'load', loaderId: 'L5' }, 'S1');
        return { frameId: 'F', loaderId: 'L5' };
      },
      download: () => () => ({
        frameId: 'F',
        loaderId: 'L6',
        errorText: 'net::ERR_ABORTED',
        isDownload: true,
      }),
      failed: () => () => ({
        frameId: 'F',
        loaderId: 'L7',
        errorText: 'net::ERR_CONNECTION_REFUSED',
      }),
      'same document': () => () => ({ frameId: 'F' }),
      'invalid URL (CDP error)': () => () => {
        throw new FakeCdpError(-32000, 'Cannot navigate to invalid URL');
      },
    };
    for (const [path, handler] of Object.entries(paths)) {
      const result = await settlesOnlyAfterDisable(handler);
      expect({ path, ...result }).toEqual({ path, before: false, after: true });
    }
  });

  it('gives up waiting for Network.disable with the caller’s budget', async () => {
    const { session, transport } = setup({
      handlers: {
        'Page.navigate': () => ({
          frameId: 'F',
          loaderId: 'L8',
          errorText: 'net::ERR_ABORTED',
          isDownload: true,
        }),
      },
    });
    transport.held.add('Network.disable');
    await expect(
      session.navigate?.('https://shop.test/report.csv', { timeoutMs: 20 }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });

  it('stops a navigation that never answered before turning Network off', async () => {
    for (const how of ['timeout', 'cancel'] as const) {
      const { session, transport } = setup();
      transport.held.add('Page.navigate');
      const controller = new AbortController();
      const pending = session.navigate?.(
        'https://hanging.test/',
        how === 'timeout' ? { timeoutMs: 20 } : { signal: controller.signal },
      );
      if (how === 'cancel') setTimeout(() => controller.abort(), 10);
      await expect(pending).rejects.toMatchObject({
        code: how === 'timeout' ? 'timeout' : 'cancelled',
      });
      // Chrome holds Network.disable until a pending navigation commits, and every later
      // command queues behind it: the navigation must be stopped first.
      await new Promise((resolve) => setImmediate(resolve));
      const methods = transport.methods();
      const stop = methods.indexOf('Page.stopLoading');
      expect(stop).toBeGreaterThan(methods.indexOf('Page.navigate'));
      expect(methods.indexOf('Network.disable')).toBeGreaterThan(stop);
      // The session keeps working.
      expect((await session.tree()).nodeCount).toBeGreaterThan(0);
    }
  });

  it('does not stop the page when Page.navigate answered and only the load timed out', async () => {
    const { session, transport } = setup({
      handlers: { 'Page.navigate': () => ({ frameId: 'F', loaderId: 'L9' }) },
    });
    await expect(session.navigate?.('https://slow.test/', { timeoutMs: 20 })).rejects.toMatchObject(
      { code: 'timeout' },
    );
    expect(transport.methods()).not.toContain('Page.stopLoading');
    expect(transport.methods()).toContain('Network.disable');
  });

  it('times out with the caller’s budget, not retryable (the navigation may have happened)', async () => {
    const { session } = setup({
      handlers: { 'Page.navigate': () => ({ frameId: 'F', loaderId: 'L9' }) },
    });
    const err = await session
      .navigate?.('https://slow.test/', { timeoutMs: 20 })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'timeout', retryable: false });
  });
});

describe('navigationOutcome', () => {
  const none = new Map<string, number>();
  it('maps Page.navigate answers to protocol outcomes (§6.3)', () => {
    expect(navigationOutcome('https://a.test/', { loaderId: 'L' }, none)).toBe('loads');
    expect(
      navigationOutcome(
        'https://a.test/',
        { loaderId: 'L', errorText: 'net::ERR_HTTP_RESPONSE_CODE_FAILURE' },
        none,
      ),
    ).toBe('loads');
    expect(
      navigationOutcome('https://a.test/', { errorText: 'net::ERR_CONNECTION_RESET' }, none),
    ).toBe('navigation-failed');
    expect(
      navigationOutcome('https://a.test/', { errorText: 'net::ERR_BLOCKED_BY_CLIENT' }, none),
    ).toBe('navigation-failed');
    expect(navigationOutcome('http://a.test:1/', { errorText: 'net::ERR_UNSAFE_PORT' }, none)).toBe(
      'invalid-request',
    );
    expect(
      navigationOutcome(
        'https://a.test/',
        { loaderId: 'L', errorText: 'net::ERR_ABORTED' },
        new Map([['L', 205]]),
      ),
    ).toBe('stays');
    expect(
      navigationOutcome(
        'https://a.test/',
        { loaderId: 'L', errorText: 'net::ERR_ABORTED' },
        new Map([['L', 200]]),
      ),
    ).toBe('navigation-failed');
    expect(navigationOutcome('FTP://a.test/', { errorText: 'net::ERR_ABORTED' }, none)).toBe(
      'invalid-request',
    );
    expect(navigationOutcome('', { errorText: 'net::ERR_ABORTED' }, none)).toBe('invalid-request');
  });
});

describe('ChromiumSession.screenshot', () => {
  it('decodes the image and reads its size', async () => {
    const { session } = setup();
    const shot = await session.screenshot();
    expect(shot).toMatchObject({ format: 'png', width: 2, height: 1, scale: 1, rotation: 0 });
    expect(shot.data[0]).toBe(0x89);
    expect(shot.region).toBeUndefined();
  });

  it('converts a viewport region to a page clip and passes JPEG quality', async () => {
    const { session, transport } = setup();
    const region = { x: 10, y: 20, width: 30, height: 40 };
    const shot = await session.screenshot({ format: 'jpeg', quality: 70, region });
    expect(shot.region).toEqual(region);
    const params = transport.sent.find((c) => c.method === 'Page.captureScreenshot')?.params;
    expect(params).toMatchObject({
      format: 'jpeg',
      quality: 70,
      clip: { x: 10, y: 647, width: 30, height: 40, scale: 1 },
    });
  });

  it('rejects an empty region', async () => {
    const { session } = setup();
    const err = await session
      .screenshot({ region: { x: 0, y: 0, width: 0, height: 10 } })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid-request' });
  });
});

describe('ChromiumSession cookies', () => {
  /** A cookie store like Chrome's: keyed by name, domain and path; `dropped` is never stored. */
  function cookieStore(initial: CdpCookie[], duringBatch?: (store: CdpCookie[]) => void) {
    let store = [...initial];
    let batches = 0;
    const same = (a: CdpCookie | CdpCookieParam, b: CdpCookie | CdpCookieParam) =>
      a.name === b.name && a.domain === b.domain && a.path === b.path;
    const handlers: Record<string, Handler> = {
      'Storage.getCookies': () => ({ cookies: store.map((c) => ({ ...c })) }),
      'Storage.setCookies': (params) => {
        for (const p of params['cookies'] as CdpCookieParam[]) {
          store = store.filter((c) => !same(c, p));
          if (p.name === 'dropped' || p.expires === 1) continue;
          store.push({ ...p, expires: p.expires ?? -1, session: p.expires === undefined });
        }
        if (batches++ === 0) duringBatch?.(store);
      },
    };
    return { handlers, store: () => store };
  }
  const stored = (name: string, value: string, domain = 'shop.test'): CdpCookie => ({
    name,
    value,
    domain,
    path: '/',
    expires: -1,
    session: true,
    httpOnly: false,
    secure: false,
  });

  it('undoes only what a refused batch changed, not cookies the page set or removed meanwhile', async () => {
    const { handlers, store } = cookieStore(
      [
        stored('sid', 'old-sid'),
        stored('csrf', 'csrf-1'),
        stored('evictable', 'e'),
        stored('logout', 'l', 'other.test'),
      ],
      (s) => {
        // Between the driver's two reads: the server renews csrf, adds lastSeen and deletes a
        // cookie on another site; the store evicts a cookie of the batch's domain.
        const csrf = s.findIndex((c) => c.name === 'csrf');
        s[csrf] = { ...stored('csrf', 'csrf-2') };
        s.push(stored('lastSeen', '12345'));
        s.splice(
          s.findIndex((c) => c.name === 'logout'),
          1,
        );
        s.splice(
          s.findIndex((c) => c.name === 'evictable'),
          1,
        );
      },
    );
    const { session } = setup({ handlers });
    const error = await session
      .setCookies([
        { name: 'sid', value: 'new-sid', domain: 'shop.test' },
        { name: 'dropped', value: 'x', domain: 'shop.test' },
      ])
      .catch((e: unknown) => e as PrismError);
    expect(error).toMatchObject({ code: 'invalid-request' });
    expect(error?.message).toContain('did not store cookies[1] ("dropped")');
    const byName = Object.fromEntries(store().map((c) => [c.name, c.value]));
    // The batch's sid is put back, the evicted cookie restored; the page's changes stay.
    expect(byName).toEqual({ sid: 'old-sid', csrf: 'csrf-2', lastSeen: '12345', evictable: 'e' });
  });

  it('puts back a replaced cookie bound to its source scheme and port', async () => {
    const { handlers, store } = cookieStore([
      { ...stored('sid', 'old-sid'), secure: true, sourceScheme: 'Secure', sourcePort: 443 },
    ]);
    const { session, transport } = setup({ handlers });
    await session
      .setCookies([
        { name: 'sid', value: 'new-sid', domain: 'shop.test', secure: true },
        { name: 'dropped', value: 'x', domain: 'shop.test' },
      ])
      .catch(() => undefined);
    const undo = transport.sent.filter((c) => c.method === 'Storage.setCookies')[1];
    expect(undo?.params['cookies']).toEqual([
      expect.objectContaining({
        name: 'sid',
        value: 'old-sid',
        sourceScheme: 'Secure',
        sourcePort: 443,
      }),
    ]);
    expect(store()).toEqual([
      expect.objectContaining({
        name: 'sid',
        value: 'old-sid',
        sourceScheme: 'Secure',
        sourcePort: 443,
      }),
    ]);
  });

  it('accepts a cookie whose expiry passed between the set and the read-back', async () => {
    let clock = 1_700_000_000_000;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const handlers: Record<string, Handler> = {
        'Storage.getCookies': () => ({ cookies: [] }),
        // The store keeps it, but it expires before the driver reads the store back.
        'Storage.setCookies': () => {
          clock += 2_000;
        },
      };
      const { session } = setup({ handlers });
      await session.setCookies([
        { name: 'flash', value: 'v', domain: 'shop.test', expires: clock + 1_000 },
      ]);
    } finally {
      now.mockRestore();
    }
  });

  it('expires the cookies a filtered clear selects with their source scheme and port, and reads back', async () => {
    const { handlers, store } = cookieStore([
      { ...stored('sid', 's'), secure: true, sourceScheme: 'Secure', sourcePort: 443 },
      stored('keep', 'k'),
    ]);
    const { session, transport } = setup({ handlers });
    await session.clearCookies({ name: 'sid' });
    expect(store().map((c) => c.name)).toEqual(['keep']);
    const sent = transport.sent.filter((c) => c.method === 'Storage.setCookies');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.params['cookies']).toEqual([
      expect.objectContaining({ name: 'sid', expires: 1, sourceScheme: 'Secure', sourcePort: 443 }),
    ]);
    // Read before and after the removal.
    expect(transport.methods().filter((m) => m === 'Storage.getCookies')).toHaveLength(2);
  });

  it('retries a filtered clear once when a selected cookie survives, then names it', async () => {
    const survivor = { ...stored('sid', 'stubborn'), secure: true };
    let attempts = 0;
    let keepFor = 1;
    const handlers: Record<string, Handler> = {
      'Storage.getCookies': () => ({ cookies: attempts <= keepFor ? [survivor] : [] }),
      'Storage.setCookies': () => {
        attempts++;
      },
    };
    // Survives the first attempt only: the retry removes it.
    const { session } = setup({ handlers });
    await session.clearCookies({ name: 'sid' });
    expect(attempts).toBe(2);
    // Survives both: rejected, naming the cookie and never its value.
    attempts = 0;
    keepFor = Infinity;
    const err = await session.clearCookies({ name: 'sid' }).catch((e: unknown) => e as PrismError);
    expect(attempts).toBe(2);
    expect(err).toMatchObject({ code: 'internal', details: { cookies: ['sid'] } });
    expect(err?.message).toContain('could not remove the cookies "sid" (shop.test/)');
    expect(err?.message).not.toContain('stubborn');
  });

  it('leaves a cookie the server set again during a filtered clear', async () => {
    const { handlers, store } = cookieStore([stored('sid', 'old')], (s) => {
      s.push(stored('sid', 'renewed'));
    });
    const { session, transport } = setup({ handlers });
    await session.clearCookies({ name: 'sid' });
    expect(store().map((c) => c.value)).toEqual(['renewed']);
    expect(transport.methods().filter((m) => m === 'Storage.setCookies')).toHaveLength(1);
  });

  it('registers the values of auth cookies it reads or sets, so reports mask them', async () => {
    const { handlers } = cookieStore([
      { ...stored('sid', 'read-sid-77'), httpOnly: true },
      stored('jwt', 'eyJ0eXAiOiJKV1QifQ.read.sig'),
      stored('lang', 'en-US'),
    ]);
    const { session } = setup({ handlers });
    const cookies = await session.getCookies();
    expect(cookies.map((c) => c.value)).toEqual([
      'read-sid-77',
      'eyJ0eXAiOiJKV1QifQ.read.sig',
      'en-US',
    ]);
    await session.setCookies([
      { name: 'auth', value: 'set-auth-88', domain: 'shop.test', httpOnly: true },
    ]);
    expect(maskSecrets('read-sid-77 eyJ0eXAiOiJKV1QifQ.read.sig en-US set-auth-88')).toBe(
      '*** *** en-US ***',
    );
    // P0-25e: the short value is masked as its name=value pair, never as a bare word.
    expect(maskSecrets('lang=en-US; Path=/')).toBe('lang=***; Path=/');
  });

  it('masks short values of the cookies it reads and sets in reports and console output (P0-25e)', async () => {
    const { handlers } = cookieStore([stored('sid', '7'), stored('consent', 'true')]);
    const { session } = setup({ handlers });
    const cookies = await session.getCookies();
    expect(cookies.map((c) => c.value)).toEqual(['7', 'true']);
    const shown = inspect(cookies, { breakLength: Infinity });
    expect(shown).toContain("name: 'sid', value: '***'");
    expect(shown).toContain("name: 'consent', value: '***'");
    expect(shown).not.toMatch(/'7'|'true'/);
    await session.setCookies([{ name: 'tk', value: 'a1b', domain: 'shop.test' }]);
    expect(maskSecrets('cookie: sid=7; consent=true; tk=a1b')).toBe(
      'cookie: sid=***; consent=***; tk=***',
    );
    expect(maskSecrets('expected true, got 7 (a1b)')).toBe('expected true, got 7 (a1b)');
  });
});

describe('ChromiumSession lifecycle', () => {
  it('advertises the capabilities it implements', () => {
    const { session } = setup();
    expect([...session.capabilities].sort()).toEqual([
      'idle.noImplicit',
      'idle.signal',
      'state.focused',
    ]);
    expect(session.capabilities.has('find.agent')).toBe(false);
  });

  it('serialises calls: a tree waits for a running screenshot', async () => {
    const { session, transport } = setup();
    transport.held.add('Page.captureScreenshot');
    const shot = session.screenshot();
    const tree = session.tree();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(transport.methods()).not.toContain('DOMSnapshot.captureSnapshot');
    const held = transport.sent.find((c) => c.method === 'Page.captureScreenshot');
    transport.held.clear();
    if (held !== undefined) await transport.answer(held);
    await shot;
    await tree;
    expect(transport.methods()).toContain('DOMSnapshot.captureSnapshot');
  });

  it('close cancels running calls, shuts down once, and later calls get session-not-found', async () => {
    const { session, transport, shutdowns } = setup();
    transport.held.add('Page.captureScreenshot');
    const running = session.screenshot().catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 1));
    await Promise.all([session.close(), session.close()]);
    expect(await running).toMatchObject({ code: 'cancelled' });
    expect(shutdowns()).toBe(1);
    await expect(session.tree()).rejects.toMatchObject({ code: 'session-not-found' });
  });

  it('turns a lost browser into app-crashed', async () => {
    const { session, transport } = setup();
    transport.held.add('DOMSnapshot.captureSnapshot');
    const running = session.tree().catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 1));
    transport.crash();
    expect(await running).toMatchObject({ code: 'app-crashed' });
    await expect(session.screenshot()).rejects.toMatchObject({ code: 'app-crashed' });
  });

  it('turns a crashed page into app-crashed', async () => {
    const { session, transport } = setup();
    transport.emit('Inspector.targetCrashed', {}, 'S1');
    await expect(session.tree()).rejects.toMatchObject({ code: 'app-crashed' });
  });
});

const CONTEXT_DESTROYED = new FakeCdpError(-32000, 'Execution context was destroyed.');

/** Fails the first `times` calls whose params match `when`, then defers to `then`. */
function failingFirst(
  times: number,
  when: (params: Record<string, unknown>) => boolean,
  then: Handler,
  error: unknown = CONTEXT_DESTROYED,
): Handler {
  let failures = 0;
  return (params, sessionId) => {
    if (when(params) && failures < times) {
      failures++;
      throw error;
    }
    return then(params, sessionId);
  };
}

const isIdle = (params: Record<string, unknown>) =>
  String(params['expression']).includes('MutationObserver');
const evaluateDefault: Handler = (params) => {
  const expression = String(params['expression']);
  if (expression.includes('devicePixelRatio')) {
    return { result: { value: { width: 800, height: 600, scale: 1 } } };
  }
  if (expression.includes('MutationObserver')) {
    return { result: { value: { settled: true, waitedMs: 50, animating: false } } };
  }
  return { result: { objectId: 'doc' } };
};

describe('page navigation during a call', () => {
  it('re-runs tree() on the new document when settle is interrupted', async () => {
    const { session, transport } = setup({
      handlers: { 'Runtime.evaluate': failingFirst(2, isIdle, evaluateDefault) },
    });
    const snapshot = await session.tree({ settle: { maxWaitMs: 200 } });
    expect(snapshot.idle?.settled).toBe(true);
    expect(transport.sent.filter((c) => isIdle(c.params))).toHaveLength(3);
  });

  it('re-runs waitForIdle and find on the new document', async () => {
    const { session, transport } = setup({
      handlers: {
        'Runtime.evaluate': failingFirst(
          1,
          isIdle,
          evaluateDefault,
          new FakeCdpError(-32000, 'Inspected target navigated or closed'),
        ),
      },
    });
    const callFunctionOn = transport.handlers['Runtime.callFunctionOn'] as Handler;
    transport.handlers['Runtime.callFunctionOn'] = failingFirst(
      1,
      (params) => params['functionDeclaration'] === FIND_SOURCE,
      callFunctionOn,
      new FakeCdpError(-32000, 'Cannot find context with specified id'),
    );
    await expect(session.waitForIdle({ maxWaitMs: 100 })).resolves.toMatchObject({
      settled: true,
    });
    await expect(session.find({ kind: 'testId', value: 'save' })).resolves.toMatchObject({
      total: 1,
    });
  });

  it('gives up with timeout when the page keeps navigating', async () => {
    const { session } = setup({
      handlers: { 'Runtime.evaluate': failingFirst(1e9, isIdle, evaluateDefault) },
    });
    const err = await session
      .tree({ settle: { maxWaitMs: 50 }, timeoutMs: 50 })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'timeout', retryable: true });
  });

  it('turns a navigation during the checks of a node action into retryable stale-node', async () => {
    const { session } = setup({
      handlers: {
        'Runtime.callFunctionOn': () => {
          throw CONTEXT_DESTROYED;
        },
      },
    });
    const { pick } = await snapshotWith(session);
    const err = await session
      .tap({ node: pick((n) => n.testId === 'email').ref }, { checks: { stableMs: 50 } })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'stale-node', retryable: true });
  });

  it('turns a navigation during the settle of a node action into stale-node, and of a locator action into stale-snapshot', async () => {
    const { session } = setup({
      handlers: { 'Runtime.evaluate': failingFirst(1, isIdle, evaluateDefault) },
    });
    const { pick } = await snapshotWith(session);
    const err = await session
      .tap({ node: pick((n) => n.testId === 'email').ref }, { settle: { maxWaitMs: 100 } })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'stale-node', retryable: true });

    const locator = setup();
    await snapshotWith(locator.session);
    const findScripts = locator.transport.handlers['Runtime.callFunctionOn'] as Handler;
    // The find runs; the page navigates during the checks that follow.
    locator.transport.handlers['Runtime.callFunctionOn'] = (params, sessionId) => {
      if (locator.page.call(params) !== undefined) return findScripts(params, sessionId);
      throw CONTEXT_DESTROYED;
    };
    const fromLocator = await locator.session
      .tap({ locator: { kind: 'css', selector: 'button' } })
      .catch((e: unknown) => e);
    expect(fromLocator).toMatchObject({ code: 'stale-snapshot', retryable: true });
  });

  it('turns a navigation before typing into stale-node', async () => {
    const { session } = setup({
      handlers: {
        'Runtime.callFunctionOn': () => {
          throw CONTEXT_DESTROYED;
        },
      },
    });
    await expect(session.type(undefined, 'a')).rejects.toMatchObject({ code: 'stale-node' });
  });
});

describe('find and the DOM agent', () => {
  it('never enables the DOM agent, so the page does not stream DOM events to the session', async () => {
    const { session, transport } = setup();
    await session.find({ kind: 'css', selector: 'button' }, { ancestors: true });
    await session.find({ kind: 'xpath', expr: '//button' });
    await session.tap({ locator: { kind: 'css', selector: 'button' } });
    const enabling = [
      'DOM.enable',
      'DOM.getDocument',
      'DOM.pushNodesByBackendIdsToFrontend',
      'DOM.requestNode',
    ];
    expect(transport.methods().filter((m) => enabling.includes(m))).toEqual([]);
  });
});

describe('find with scope', () => {
  it('runs css on the scope element and keeps only its descendants', async () => {
    const { session, transport } = setup({ hits: [SAVE, 1] });
    const { pick } = await snapshotWith(session);
    const save = pick((n) => n.testId === 'save');
    const result = await session.find({ kind: 'css', selector: 'b' }, { scope: save.ref });
    const query = transport.sent
      .filter(
        (c) =>
          c.method === 'Runtime.callFunctionOn' && c.params['functionDeclaration'] === FIND_SOURCE,
      )
      .at(-1);
    expect(query?.params['objectId']).toBe(`el-${String(save.node.raw?.['backendNodeId'])}`);
    expect(query?.params['arguments']).toEqual([
      { value: 'css' },
      { value: 'b' },
      { value: 'data-testid' },
      { value: true },
    ]);
    // Neither the scope itself (40) nor the email field (1) is below the scope.
    expect(result.total).toBe(0);
  });

  it('runs xpath with the scope as the context node', async () => {
    const { session, transport } = setup();
    const { pick } = await snapshotWith(session);
    const main = pick((n) => n.nativeType === 'main');
    const result = await session.find({ kind: 'xpath', expr: './/button' }, { scope: main.ref });
    const query = transport.sent.filter(
      (c) =>
        c.method === 'Runtime.callFunctionOn' && c.params['functionDeclaration'] === FIND_SOURCE,
    );
    expect(query.at(-1)?.params['objectId']).toBe(`el-${String(main.node.raw?.['backendNodeId'])}`);
    expect(query.at(-1)?.params['arguments']).toEqual([
      { value: 'xpath' },
      { value: './/button' },
      { value: 'data-testid' },
      { value: true },
    ]);
    expect(result.matches.map((m) => m.node.testId)).toEqual(['save']);
  });

  it('filters testId matches by ancestry', async () => {
    const { session } = setup();
    const { pick } = await snapshotWith(session);
    const host = pick((n) => n.raw?.['shadowHost'] === true);
    const header = pick((n) => n.nativeType === 'header');
    const inHost = await session.find({ kind: 'testId', value: 'shadow-btn' }, { scope: host.ref });
    expect(inHost.total).toBe(1);
    const inHeader = await session.find(
      { kind: 'testId', value: 'shadow-btn' },
      { scope: header.ref },
    );
    expect(inHeader.total).toBe(0);
  });

  it('rejects a scope from an evicted snapshot, and a scope that left the page', async () => {
    const { session, transport, page } = setup();
    const { pick } = await snapshotWith(session);
    const save = pick((n) => n.testId === 'save');
    for (let i = 0; i < 4; i++) await session.tree();
    await expect(
      session.find({ kind: 'testId', value: 'x' }, { scope: save.ref }),
    ).rejects.toMatchObject({ code: 'stale-snapshot' });

    const fresh = await snapshotWith(session);
    const scope = fresh.pick((n) => n.testId === 'save');
    const removed = (fixture.dom.documents[0]?.nodes.backendNodeId ?? []).map((id) =>
      id === scope.node.raw?.['backendNodeId'] ? -5 : id,
    );
    const without = {
      ...fixture.dom,
      documents: [
        {
          ...(fixture.dom.documents[0] as CdpCaptureSnapshot['documents'][number]),
          nodes: { ...fixture.dom.documents[0]?.nodes, backendNodeId: removed },
        },
      ],
    };
    // The page walk no longer reaches the scope, so the driver asks a full snapshot, which no
    // longer has it either.
    page.unreachable.add(scope.node.raw?.['backendNodeId'] as number);
    transport.handlers['DOMSnapshot.captureSnapshot'] = () => without;
    await expect(
      session.find({ kind: 'testId', value: 'x' }, { scope: scope.ref }),
    ).rejects.toMatchObject({ code: 'stale-node', details: { param: 'scope' } });

    // A scope that cannot even be resolved is gone without a snapshot.
    transport.handlers['DOM.resolveNode'] = () => {
      throw new FakeCdpError(-32000, 'No node with given id found');
    };
    await expect(
      session.find({ kind: 'testId', value: 'save' }, { scope: scope.ref }),
    ).rejects.toMatchObject({ code: 'stale-node', details: { param: 'scope' } });
  });
});

describe('stability and idle are per call', () => {
  it('does not let an older settled snapshot waive stableMs or appear as this call’s idle', async () => {
    const { session, transport } = setup();
    const snapshot = await session.tree({ settle: { maxWaitMs: 200 }, include: { raw: true } });
    expect(snapshot.idle?.settled).toBe(true);
    const { pick } = await snapshotWith(session);
    const { ref } = pick((n) => n.testId === 'email');
    const settledRef = { snapshotId: snapshot.snapshotId, nodeId: ref.nodeId };
    const result = await session.tap({ node: settledRef }, { checks: { stableMs: 50 } });
    const inspect = transport.sent
      .filter(
        (c) =>
          c.method === 'Runtime.callFunctionOn' &&
          String(c.params['functionDeclaration']).includes('elementFromPoint'),
      )
      .at(-1);
    expect(
      (inspect?.params['arguments'] as { value?: { stableMs: number } }[])[1]?.value?.stableMs,
    ).toBe(50);
    expect(result.idle).toBeUndefined();
  });
});

describe('staleness compares role (§7.2)', () => {
  it('rejects a node whose role changed', async () => {
    const { session, roles } = setup();
    const { pick } = await snapshotWith(session);
    const save = pick((n) => n.testId === 'save');
    roles.set(save.node.raw?.['backendNodeId'] as number, 'link');
    const err = await session.tap({ node: save.ref }).catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'stale-node',
      details: { expected: { role: 'button' }, actual: { role: 'link' } },
    });
  });

  it('accepts roles that come from context rules and from tags', async () => {
    const { session } = setup();
    const { pick } = await snapshotWith(session);
    // A button inside a tablist is a tab in the snapshot; the AX tree says button.
    await expect(
      session.tap({ node: pick((n) => n.text === 'Tab one').ref }),
    ).resolves.toBeDefined();
    // A node hidden from the AX tree gets its role from its tag both times.
    await expect(
      session.tap({ node: pick((n) => n.text === 'Hidden from AT').ref }),
    ).resolves.toBeDefined();
  });
});

describe('find without a full snapshot (P0-06b)', () => {
  const FULL = ['DOMSnapshot.captureSnapshot', 'Accessibility.getFullAXTree'];

  it('answers css, xpath, testId and locator taps without DOMSnapshot or the full AX tree', async () => {
    const { session, transport } = setup();
    await session.find({ kind: 'css', selector: 'button' }, { ancestors: true });
    await session.find({ kind: 'xpath', expr: '//button' });
    await session.find({ kind: 'testId', value: 'email' });
    await session.tap({ locator: { kind: 'css', selector: 'button' } });
    expect(transport.methods().filter((m) => FULL.includes(m))).toEqual([]);
  });

  it('gives every recorded node the fields, path, counts and ancestors tree() gives it', async () => {
    const { session, page } = setup();
    for (const entry of page.built.entries.values()) {
      page.hits = [entry.backendNodeId];
      const result = await session.find({ kind: 'xpath', expr: '//x' }, { ancestors: true });
      expect(result.total).toBe(1);
      expect(result.truncated).toBe(false);
      expect(result.searched).toBe(page.built.snapshot.nodeCount);
      const match = result.matches[0];
      const { id: _id, children, raw: _raw, ...fields } = entry.node;
      const { id: _mid, childCount, ...matched } = match?.node ?? { id: '', childCount: -1 };
      expect(matched).toEqual(fields);
      expect(childCount).toBe(children.length);
      expect(match?.path).toEqual(entry.path);
      expect(match?.siblingCount).toBe(entry.siblingCount);
      const expected: unknown[] = [];
      for (let id = entry.parentId; id !== undefined; ) {
        const ancestor = page.built.entries.get(id);
        if (ancestor === undefined) break;
        expected.unshift({
          role: ancestor.node.role,
          nativeType: ancestor.node.nativeType,
          testId: ancestor.node.testId,
          name: ancestor.node.name,
          index: ancestor.path.at(-1) ?? 0,
        });
        id = ancestor.parentId;
      }
      expect(match?.ancestors).toEqual(expected);
    }
  });

  it('masks passwords on the partial path', async () => {
    const { session, page } = setup();
    const pw = [...page.built.entries.values()].find((e) => e.node.password);
    page.hits = [pw?.backendNodeId ?? -1];
    const result = await session.find({ kind: 'css', selector: '#pw' });
    expect(result.matches[0]?.node).toMatchObject({ password: true, value: null, text: null });
  });

  it('falls back to a full snapshot when a closed shadow root is on the chain', async () => {
    const { session, transport, page } = setup();
    const main = [...page.built.entries.values()].find((e) => e.node.nativeType === 'main');
    page.closedShadow.add(main?.backendNodeId ?? -1);
    const result = await session.find({ kind: 'css', selector: 'button' }, { ancestors: true });
    expect(transport.methods()).toContain('DOMSnapshot.captureSnapshot');
    expect(result.matches[0]?.node.testId).toBe('save');
    expect(result.matches[0]?.ancestors?.at(-1)?.nativeType).toBe('main');
  });

  it('applies filter.enabled with partial AX nodes of the candidates, then nth and max', async () => {
    const email = 1;
    const { session } = setup({ hits: [SAVE, email] });
    const enabled = await session.find({
      kind: 'css',
      selector: 'input, button',
      filter: { enabled: true },
    });
    expect(enabled.matches.map((m) => m.node.testId)).toEqual(['email']);
    const disabled = await session.find({
      kind: 'css',
      selector: 'input, button',
      filter: { enabled: false },
    });
    expect(disabled.matches.map((m) => m.node.testId)).toEqual(['save']);
    const capped = await session.find({ kind: 'css', selector: 'x' }, { max: 1 });
    expect(capped).toMatchObject({ total: 2 });
    expect(capped.matches.map((m) => m.node.testId)).toEqual(['email']);
    const last = await session.find({ kind: 'css', selector: 'x', nth: -1 });
    expect(last.matches.map((m) => m.node.testId)).toEqual(['save']);
    const none = await session.find({ kind: 'testId', value: 'nope' });
    expect(none).toMatchObject({ total: 0, matches: [] });
    expect(none.snapshotId).toMatch(/^abcdefgh\.s-\d+$/);
  });

  it('keeps find snapshots for node targets: tap, staleness, retargeting and eviction', async () => {
    const { session, page, names } = setup();
    await snapshotWith(session); // for the fake page's INSPECT fingerprints
    const found = await session.find({ kind: 'testId', value: 'email' });
    const ref = { snapshotId: found.snapshotId, nodeId: found.matches[0]?.node.id ?? '' };
    await expect(session.tap({ node: ref })).resolves.toBeDefined();
    const email = [...page.built.entries.values()].find((e) => e.node.testId === 'email');
    names.set(email?.backendNodeId ?? -1, 'Other');
    await expect(session.tap({ node: ref })).rejects.toMatchObject({ code: 'stale-node' });

    const bold = [...page.built.entries.values()].find((e) => e.node.nativeType === 'b');
    page.hits = [bold?.backendNodeId ?? -1];
    const tapped = await session.tap({ locator: { kind: 'css', selector: 'b' } });
    expect(tapped.actedOn).toMatchObject({ role: 'button', nativeType: 'button' });
    expect(tapped.match?.ancestors.at(-1)?.nativeType).toBe('button');

    for (let i = 0; i < 4; i++) await session.find({ kind: 'testId', value: 'email' });
    await expect(session.tap({ node: ref })).rejects.toMatchObject({ code: 'stale-snapshot' });
  });

  const finds = (transport: FakeTransport) =>
    transport.sent.filter(
      (c) =>
        c.method === 'Runtime.callFunctionOn' && c.params['functionDeclaration'] === FIND_SOURCE,
    ).length;

  it('asks again when a candidate is detached or the page changes between round trips', async () => {
    const { session, transport, page } = setup();
    // The chain script fails on a node detached since the walk, then reports a mutation.
    page.chainChanges.push('throws', 'changed');
    const result = await session.find({ kind: 'css', selector: 'button' }, { ancestors: true });
    expect(result.matches.map((m) => m.node.testId)).toEqual(['save']);
    expect(finds(transport)).toBe(3);
    expect(transport.methods()).not.toContain('DOMSnapshot.captureSnapshot');

    // A change seen only by the text script is a change too.
    page.textChanges = 1;
    await expect(session.find({ kind: 'testId', value: 'email' })).resolves.toMatchObject({
      total: 1,
    });
  });

  it('answers from a full snapshot when the page keeps changing, never with internal', async () => {
    const { session, transport, page } = setup();
    page.chainChanges.push('changed', 'throws', 'changed');
    const result = await session.find({ kind: 'css', selector: 'button' }, { ancestors: true });
    expect(finds(transport)).toBe(3);
    expect(transport.methods()).toContain('DOMSnapshot.captureSnapshot');
    expect(result.matches.map((m) => m.node.testId)).toEqual(['save']);
    expect(result.matches[0]?.ancestors?.at(-1)?.nativeType).toBe('main');
  });

  it('answers testId from a full snapshot when the document has a closed shadow root', async () => {
    const { session, transport, page } = setup();
    page.closedRootInDocument = true;
    const byTestId = await session.find({ kind: 'testId', value: 'shadow-btn' });
    expect(byTestId.total).toBe(1);
    expect(transport.methods()).toContain('DOMSnapshot.captureSnapshot');
    const whole = transport.sent.find(
      (c) => c.method === 'DOM.describeNode' && c.params['depth'] === -1,
    );
    expect(whole?.params).toMatchObject({ pierce: true });

    // css and xpath cannot match inside closed trees, so they do not need the check.
    transport.sent.length = 0;
    await session.find({ kind: 'css', selector: 'button' });
    expect(transport.methods()).not.toContain('DOMSnapshot.captureSnapshot');
    expect(transport.sent.some((c) => c.params['depth'] === -1)).toBe(false);
  });

  it('stops the walk’s mutation observer when the find ends', async () => {
    const { session, transport, page } = setup();
    await session.find({ kind: 'css', selector: 'button' });
    page.chainChanges.push('changed');
    await session.find({ kind: 'css', selector: 'button' });
    // Three walks (one retried after the change): each find object is stopped once.
    const done = transport.sent
      .filter(
        (c) =>
          c.method === 'Runtime.callFunctionOn' &&
          c.params['functionDeclaration'] === FIND_DONE_SOURCE,
      )
      .map((c) => String(c.params['objectId']));
    expect(done).toHaveLength(finds(transport));
    expect(new Set(done).size).toBe(done.length);
    expect(done.every((id) => id.startsWith('find-'))).toBe(true);
  });
});
