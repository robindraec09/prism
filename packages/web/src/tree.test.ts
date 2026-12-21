import { readFileSync } from 'node:fs';

import { KNOWN_ROLES, type UiNode } from '@prismtest/core';
import { describe, expect, it } from 'vitest';

import {
  buildSnapshot,
  fingerprintOf,
  mapAxRole,
  closedDetailsProbes,
  scrollCandidates,
  type BuildSnapshotInput,
  type CdpAxNode,
  type CdpCaptureSnapshot,
  type Viewport,
} from './tree.js';

/** Recorded by scripts/record-fixture.mjs from scripts/fixture-page.html (scrolled by 627 px). */
const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/fixture-page.cdp.json', import.meta.url), 'utf8'),
) as { viewport: Viewport; dom: CdpCaptureSnapshot; ax: CdpAxNode[] };

function build(extra: Partial<BuildSnapshotInput> = {}) {
  const built = buildSnapshot({
    dom: fixture.dom,
    ax: fixture.ax,
    viewport: fixture.viewport,
    snapshotId: 'abcdefgh.s-1',
    capturedAt: '2026-11-30T10:00:00.000Z',
    context: 'web:TARGET1',
    ...extra,
  });
  if (built === undefined) throw new Error('no snapshot');
  return built;
}

function all(node: UiNode): UiNode[] {
  return [node, ...node.children.flatMap(all)];
}

function find(root: UiNode, predicate: (n: UiNode) => boolean): UiNode {
  const node = all(root).find(predicate);
  if (node === undefined) throw new Error('node not found');
  return node;
}

describe('buildSnapshot on a recorded Chromium capture', () => {
  const { snapshot, entries } = build();
  const nodes = all(snapshot.root);
  const byTestId = (id: string) => find(snapshot.root, (n) => n.testId === id);
  const byText = (text: string) => find(snapshot.root, (n) => n.text === text);

  it('fills the snapshot header for platform web (protocol.md §2.1)', () => {
    expect(snapshot).toMatchObject({
      snapshotId: 'abcdefgh.s-1',
      capturedAt: '2026-11-30T10:00:00.000Z',
      platform: 'web',
      screen: { width: 800, height: 600, scale: 1, rotation: 0, orientation: 'landscape' },
      truncated: false,
    });
    expect(snapshot.nodeCount).toBe(nodes.length);
    expect(snapshot.idle).toBeUndefined();
  });

  it('roots the tree at a document node named after the page title', () => {
    expect(snapshot.root).toMatchObject({
      id: 'n0',
      role: 'document',
      name: 'Fixture page',
      nativeType: '#document',
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      scrollable: true,
      context: 'web:TARGET1',
    });
    expect(snapshot.root.children.map((n) => n.nativeType)).toEqual(['html']);
  });

  it('numbers nodes in pre-order and indexes every node', () => {
    expect(nodes.map((n) => n.id)).toEqual(nodes.map((_, i) => `n${i}`));
    expect(entries.size).toBe(nodes.length);
    for (const node of nodes) expect(entries.get(node.id)?.node).toBe(node);
  });

  it('gives every node the required fields, known roles and its context', () => {
    for (const node of nodes) {
      expect((KNOWN_ROLES as readonly string[]).includes(node.role)).toBe(true);
      expect(node.context).toBe('web:TARGET1');
      expect(node.webContent).toBe(false);
      for (const key of [
        'visible',
        'onScreen',
        'enabled',
        'focused',
        'selected',
        'scrollable',
        'password',
      ] as const) {
        expect(typeof node[key]).toBe('boolean');
      }
      expect(node.raw).toBeUndefined();
    }
  });

  it('leaves out head, script and style, and keeps hidden elements', () => {
    const tags = new Set(nodes.map((n) => n.nativeType));
    for (const tag of ['head', 'script', 'style', 'title', 'meta'])
      expect(tags.has(tag)).toBe(false);
    const notRendered = find(
      snapshot.root,
      (n) => n.nativeType === 'button' && n.bounds.width === 0,
    );
    expect(notRendered).toMatchObject({ visible: false, onScreen: false, text: null });
  });

  it('maps roles from the accessibility tree, with list and tablist context rules', () => {
    expect(byTestId('home').role).toBe('link');
    expect(byTestId('email').role).toBe('textbox');
    expect(byTestId('save').role).toBe('button');
    expect(find(snapshot.root, (n) => n.nativeType === 'h2')).toMatchObject({
      role: 'heading',
      level: 2,
    });
    expect(find(snapshot.root, (n) => n.nativeType === 'ul').role).toBe('list');
    expect(byText('First').role).toBe('listitem');
    expect(byText('Tab one').role).toBe('tab'); // a button inside a tablist
    expect(find(snapshot.root, (n) => n.nativeType === 'select').role).toBe('combobox');
    expect(find(snapshot.root, (n) => n.name === 'Red').role).toBe('option');
    expect(find(snapshot.root, (n) => n.nativeType === 'main').role).toBe('generic');
    expect(find(snapshot.root, (n) => n.nativeType === 'label').role).toBe('generic');
  });

  it('falls back to the implicit role for nodes hidden from assistive technology', () => {
    const hidden = byText('Hidden from AT');
    expect(hidden.role).toBe('button');
    expect(hidden.name).toBeNull();
  });

  it('takes text from direct text nodes, or the whole subtree for name-from-content roles (D2)', () => {
    expect(byTestId('save').text).toBe('Save now');
    expect(find(snapshot.root, (n) => n.nativeType === 'b').text).toBe('now');
    expect(find(snapshot.root, (n) => n.nativeType === 'h2').text).toBe('Account settings');
    expect(byText('Second').nativeType).toBe('li'); // listitem is not name-from-content
    expect(find(snapshot.root, (n) => n.nativeType === 'main').text).toBeNull();
  });

  it('normalises text and names (§3.4)', () => {
    expect(byText('Plain text with spaces').nativeType).toBe('p');
  });

  it('reads values, hints and names of form fields', () => {
    expect(byTestId('email')).toMatchObject({
      name: 'Email',
      value: 'ada@example.com',
      hint: 'you@example.com',
      text: null,
      focused: true,
    });
    expect(find(snapshot.root, (n) => n.nativeType === 'select').value).toBe('Green');
    expect(find(snapshot.root, (n) => n.name === 'Green').selected).toBe(true);
  });

  it('never exposes the value of a password field (§2.9, §11)', () => {
    const pw = find(snapshot.root, (n) => n.password);
    expect(pw).toMatchObject({ role: 'textbox', name: 'Password', value: null, text: null });
    const raw = build({ includeRaw: true }).snapshot;
    const rawPw = find(raw.root, (n) => n.password);
    expect(JSON.stringify(rawPw)).not.toContain('hunter2');
    expect(JSON.stringify(raw)).not.toContain('hunter2');
  });

  it('reports states: disabled, checked (including mixed), selected tab', () => {
    expect(byTestId('save').enabled).toBe(false);
    expect(byTestId('email').enabled).toBe(true);
    expect(
      find(snapshot.root, (n) => n.name === 'Newsletter' && n.role === 'checkbox').checked,
    ).toBe(true);
    expect(find(snapshot.root, (n) => n.name === 'Some').checked).toBe('mixed');
    expect(byTestId('email').checked).toBeNull();
    expect(byText('Tab two').selected).toBe(true);
    expect(byText('Tab one').selected).toBe(false);
  });

  it('gives bounds relative to the viewport after scrolling, fixed elements included (§2.6)', () => {
    const header = find(snapshot.root, (n) => n.nativeType === 'header');
    expect(header.bounds).toEqual({ x: 680, y: 0, width: 120, height: 30 });
    const spacer = find(snapshot.root, (n) => n.nativeType === 'div' && n.bounds.height === 900);
    expect(spacer.bounds.y).toBeLessThan(0);
    expect(spacer.onScreen).toBe(true);
  });

  it('tells visible from on-screen and hidden (§2.6.1)', () => {
    const invisible = byText('Invisible');
    expect(invisible).toMatchObject({ visible: false, onScreen: false });
    expect(invisible.bounds.width).toBeGreaterThan(0);
    expect(byTestId('save')).toMatchObject({ visible: true, onScreen: true });
  });

  it('marks overflowing scroll containers as scrollable', () => {
    const scroller = find(snapshot.root, (n) => n.children.some((c) => c.text === 'Line 1'));
    expect(scroller.scrollable).toBe(true);
    expect(byTestId('save').scrollable).toBe(false);
  });

  it('inlines open shadow trees under their host', () => {
    const inShadow = byTestId('shadow-btn');
    expect(inShadow).toMatchObject({ role: 'button', name: 'In shadow', text: 'In shadow' });
    const host = entries.get(entries.get(inShadow.id)?.parentId ?? '')?.node;
    expect(host?.nativeType).toBe('div');
  });

  it('records each node’s backend node id, parent and path', () => {
    const save = byTestId('save');
    const entry = entries.get(save.id);
    expect(entry?.backendNodeId).toBeGreaterThan(0);
    let node: UiNode = snapshot.root;
    for (const index of entry?.path ?? []) node = node.children[index] as UiNode;
    expect(node).toBe(save);
    expect(entries.get(entry?.parentId ?? '')?.node.nativeType).toBe('main');
  });

  it('adds raw platform attributes on request (§2.9)', () => {
    const raw = build({ includeRaw: true }).snapshot;
    const link = find(raw.root, (n) => n.testId === 'home');
    expect(link.raw).toMatchObject({ tag: 'a', href: '#top', axRole: 'link' });
    expect(typeof link.raw?.['backendNodeId']).toBe('number');
    expect(find(raw.root, (n) => n.testId === 'email').raw).toMatchObject({ domId: 'email' });
    expect(find(raw.root, (n) => n.raw?.['shadowHost'] === true).nativeType).toBe('div');
  });

  it('reads a configured test id attribute', () => {
    const custom = build({ testIdAttribute: 'id' }).snapshot;
    expect(find(custom.root, (n) => n.testId === 'email').nativeType).toBe('input');
  });

  it('builds a fingerprint from role, testId, nativeType, text and name (§7.2)', () => {
    expect(fingerprintOf(byTestId('save'))).toEqual({
      role: 'button',
      testId: 'save',
      nativeType: 'button',
      text: 'Save now',
      name: 'Save now',
    });
  });
});

describe('buildSnapshot options', () => {
  it('stops at maxNodes and reports truncation', () => {
    const { snapshot } = build({ maxNodes: 5 });
    expect(snapshot.nodeCount).toBe(5);
    expect(snapshot.truncated).toBe(true);
  });

  it('stops at maxDepth and reports truncation', () => {
    const { snapshot } = build({ maxDepth: 2 });
    expect(all(snapshot.root).map((n) => n.nativeType)).toEqual(['#document', 'html', 'body']);
    expect(snapshot.truncated).toBe(true);
  });

  it('drops invisible nodes but keeps their visible descendants with visibleOnly', () => {
    const { snapshot } = build({ visibleOnly: true });
    expect(all(snapshot.root).every((n) => n.visible)).toBe(true);
    expect(all(snapshot.root).some((n) => n.text === 'Invisible')).toBe(false);
    expect(all(snapshot.root).some((n) => n.testId === 'save')).toBe(true);
  });

  it('captures only a subtree when given a root', () => {
    const full = build();
    const save = [...full.entries.values()].find((e) => e.node.testId === 'save');
    const sub = build({ rootBackendNodeId: save?.backendNodeId ?? -1 });
    expect(sub.snapshot.root).toMatchObject({ id: 'n0', testId: 'save', role: 'button' });
    expect(sub.snapshot.nodeCount).toBe(2);
  });

  it('returns undefined when the root node is gone', () => {
    const built = buildSnapshot({
      dom: fixture.dom,
      ax: fixture.ax,
      viewport: fixture.viewport,
      snapshotId: 'abcdefgh.s-2',
      capturedAt: '2026-11-30T10:00:00.000Z',
      context: 'web:TARGET1',
      rootBackendNodeId: 999_999,
    });
    expect(built).toBeUndefined();
  });

  it('passes the idle signal through', () => {
    expect(build({ idle: { settled: true, waitedMs: 50 } }).snapshot.idle).toEqual({
      settled: true,
      waitedMs: 50,
    });
  });
});

describe('mapAxRole (protocol.md §2.4, web)', () => {
  it.each([
    ['RootWebArea', 'document'],
    ['button', 'button'],
    ['searchbox', 'searchbox'],
    ['menuitemcheckbox', 'menuitem'],
    ['menuitemradio', 'menuitem'],
    ['table', 'grid'],
    ['treegrid', 'grid'],
    ['columnheader', 'cell'],
    ['gridcell', 'cell'],
    ['alertdialog', 'dialog'],
    ['img', 'image'],
    ['image', 'image'],
    ['figure', 'group'],
    ['StaticText', 'text'],
    ['paragraph', 'generic'],
    ['none', 'generic'],
    ['Iframe', 'generic'],
    ['navigation', 'generic'],
  ])('maps %s to %s', (axRole, role) => {
    expect(mapAxRole(axRole)).toBe(role);
  });
});

/** The fixture as the driver captures it since P0-06c: without DOM rects. */
function withoutRects(): CdpCaptureSnapshot {
  const doc = fixture.dom.documents[0];
  if (doc === undefined) throw new Error('no document');
  const { scrollRects: _s, clientRects: _c, ...layout } = doc.layout;
  return { ...fixture.dom, documents: [{ ...doc, layout }] };
}

describe('scroll sizes instead of DOM rects (P0-06c)', () => {
  it('lists the elements with a scrolling overflow, once each, without pseudo-elements', () => {
    const candidates = scrollCandidates(fixture.dom);
    expect(candidates.length).toBeGreaterThan(0);
    expect(new Set(candidates).size).toBe(candidates.length);
    const { entries } = build();
    // The document's own scrollable comes from its content size, not from scroll sizes.
    const scrollers = [...entries.values()].filter(
      (e) => e.node.scrollable && e.node.role !== 'document',
    );
    expect(scrollers.length).toBeGreaterThan(0);
    // Every scrollable element is a candidate; candidates are few.
    for (const entry of scrollers) expect(candidates).toContain(entry.backendNodeId);
    expect(candidates.length).toBeLessThan(10);
  });

  it('builds the same snapshot from the candidates’ sizes as from DOM rects', () => {
    const doc = fixture.dom.documents[0];
    if (doc === undefined) throw new Error('no document');
    const layoutOf = new Map<number, number>();
    doc.layout.nodeIndex.forEach((n, l) => {
      if (!layoutOf.has(n)) layoutOf.set(n, l);
    });
    const scrollSizes = new Map<number, readonly number[]>();
    for (const backendNodeId of scrollCandidates(fixture.dom)) {
      const nodeIndex = (doc.nodes.backendNodeId ?? []).indexOf(backendNodeId);
      const l = layoutOf.get(nodeIndex) ?? -1;
      const [, , sw = 0, sh = 0] = doc.layout.scrollRects?.[l] ?? [];
      const [, , cw = 0, ch = 0] = doc.layout.clientRects?.[l] ?? [];
      scrollSizes.set(backendNodeId, [sw, cw, sh, ch]);
    }
    const withRects = build({ includeRaw: true }).snapshot;
    const withSizes = build({ dom: withoutRects(), scrollSizes, includeRaw: true }).snapshot;
    expect(withSizes).toEqual(withRects);
    // Without sizes nothing scrolls, so the sizes are what decides.
    const none = build({ dom: withoutRects(), includeRaw: true }).snapshot;
    expect(all(none.root).some((n) => n.scrollable && n.role !== 'document')).toBe(false);
  });
});

/**
 * An element of a synthetic capture: laid out (a 100x20 box) unless `laid: false` (no layout
 * object) or `laid: 'never'` (a layout object never laid out: an empty box at the viewport's
 * top-left corner, as Chrome reports skipped content with its accessibility mode on).
 */
interface Spec {
  readonly tag: string;
  readonly attrs?: Record<string, string>;
  readonly text?: string;
  readonly laid?: boolean | 'never';
  /** How the element's own text node is laid out; as `laid` by default. */
  readonly textLaid?: boolean | 'never';
  readonly cv?: string;
  readonly overflow?: string;
  readonly children?: readonly Spec[];
}

/**
 * A `DOMSnapshot.captureSnapshot` capture built by hand: every element and text node is laid
 * out unless told otherwise, as Chrome reports content it rendered once (stale layout).
 */
function synthetic(body: readonly Spec[], scrollY = 0): CdpCaptureSnapshot {
  const strings: string[] = [];
  const at = (value: string): number => {
    const i = strings.indexOf(value);
    if (i >= 0) return i;
    strings.push(value);
    return strings.length - 1;
  };
  const parentIndex: number[] = [];
  const nodeType: number[] = [];
  const nodeName: number[] = [];
  const nodeValue: number[] = [];
  const backendNodeId: number[] = [];
  const attributes: number[][] = [];
  const layout = { nodeIndex: [] as number[], styles: [] as number[][], bounds: [] as number[][] };
  const add = (parent: number, type: number, name: string, value = ''): number => {
    const i = parentIndex.length;
    parentIndex.push(parent);
    nodeType.push(type);
    nodeName.push(at(name));
    nodeValue.push(type === 3 ? at(value) : -1);
    backendNodeId.push(100 + i);
    attributes.push([]);
    return i;
  };
  const lay = (i: number, cv = 'visible', never = false, overflow = 'visible') => {
    layout.nodeIndex.push(i);
    layout.styles.push([at('visible'), at(overflow), at(overflow), at(cv)]);
    layout.bounds.push(never ? [0, scrollY, 0, 0] : [0, layout.nodeIndex.length * 20, 100, 20]);
  };
  const element = (parent: number, spec: Spec): void => {
    const i = add(parent, 1, spec.tag.toUpperCase());
    attributes[i] = Object.entries(spec.attrs ?? {}).flatMap(([k, v]) => [at(k), at(v)]);
    const never = spec.laid === 'never';
    if (spec.laid !== false) lay(i, spec.cv, never, spec.overflow);
    if (spec.text !== undefined) {
      const t = add(i, 3, '#text', spec.text);
      const textLaid = spec.textLaid ?? spec.laid;
      if (textLaid !== false) lay(t, 'visible', textLaid === 'never');
    }
    for (const child of spec.children ?? []) element(i, child);
  };
  const doc = add(-1, 9, '#document');
  lay(doc);
  const html = add(doc, 1, 'HTML');
  lay(html);
  const bodyIndex = add(html, 1, 'BODY');
  lay(bodyIndex);
  for (const spec of body) element(bodyIndex, spec);
  return {
    strings,
    documents: [
      {
        frameId: at('F'),
        nodes: { parentIndex, nodeType, nodeName, nodeValue, backendNodeId, attributes },
        layout,
        ...(scrollY === 0 ? {} : { scrollOffsetY: scrollY }),
      },
    ],
  };
}

function syntheticTree(body: readonly Spec[], extra: Partial<BuildSnapshotInput> = {}) {
  return build({ dom: synthetic(body), ax: [], ...extra });
}

const p = (id: string, children?: Spec[]): Spec => ({
  tag: 'p',
  attrs: { 'data-testid': id },
  text: id,
  ...(children === undefined ? {} : { children }),
});

describe('content skipped by a closed <details> or content-visibility: hidden (P0-06c)', () => {
  const state = (body: readonly Spec[], extra: Partial<BuildSnapshotInput> = {}) => {
    const { snapshot } = syntheticTree(body, extra);
    return Object.fromEntries(
      all(snapshot.root)
        .filter((n) => n.testId !== null)
        .map((n) => [n.testId, n.visible ? n.text : 'skipped']),
    );
  };

  it('shows only the first <summary>, wherever it is among the children', () => {
    const body = [
      {
        tag: 'details',
        children: [
          p('before'),
          { ...p('sum'), tag: 'summary' },
          { ...p('second'), tag: 'summary' },
        ],
      },
    ];
    expect(state(body)).toEqual({ before: 'skipped', sum: 'sum', second: 'skipped' });
    expect(state([{ ...body[0], attrs: { open: '' } } as Spec])).toEqual({
      before: 'before',
      sum: 'sum',
      second: 'second',
    });
  });

  it('does not count a <summary> nested in another element', () => {
    const body = [
      { tag: 'details', children: [{ tag: 'div', children: [{ ...p('deep'), tag: 'summary' }] }] },
    ];
    expect(state(body)).toEqual({ deep: 'skipped' });
  });

  it('skips a nested <details> whole when the outer one is closed', () => {
    const inner = (open: boolean): Spec => ({
      tag: 'details',
      ...(open ? { attrs: { open: '' } } : {}),
      children: [{ ...p('inner-sum'), tag: 'summary' }, p('inner-body')],
    });
    const outer = (open: boolean, innerOpen: boolean): Spec[] => [
      {
        tag: 'details',
        ...(open ? { attrs: { open: '' } } : {}),
        children: [{ ...p('outer-sum'), tag: 'summary' }, inner(innerOpen)],
      },
    ];
    expect(state(outer(false, true))).toEqual({
      'outer-sum': 'outer-sum',
      'inner-sum': 'skipped',
      'inner-body': 'skipped',
    });
    expect(state(outer(true, false))).toEqual({
      'outer-sum': 'outer-sum',
      'inner-sum': 'inner-sum',
      'inner-body': 'skipped',
    });
  });

  it('keeps the content of a closed <details> the page reports as shown', () => {
    const body: Spec[] = [
      { tag: 'details', children: [{ ...p('sum'), tag: 'summary' }, p('body')] },
    ];
    const dom = synthetic(body);
    const probes = closedDetailsProbes(dom);
    expect(probes).toHaveLength(1);
    const shown = new Set(probes.map((probe) => probe.details));
    expect(state(body, { detailsShown: shown })).toEqual({ sum: 'sum', body: 'body' });
    // An open <details>, or one whose content was never laid out, needs no question.
    expect(closedDetailsProbes(synthetic([{ ...body[0], attrs: { open: '' } } as Spec]))).toEqual(
      [],
    );
    const neverLaid: Spec[] = [
      {
        tag: 'details',
        children: [
          { ...p('s'), tag: 'summary' },
          { ...p('b'), laid: false },
        ],
      },
    ];
    expect(closedDetailsProbes(synthetic(neverLaid))).toEqual([]);
  });

  it('skips the content, own text included, of content-visibility: hidden', () => {
    const body: Spec[] = [
      {
        tag: 'div',
        cv: 'hidden',
        attrs: { 'data-testid': 'host' },
        text: 'own',
        children: [p('in')],
      },
    ];
    expect(state(body)).toEqual({ host: null, in: 'skipped' });
  });

  it('gives a tree({ root }) inside skipped content no box', () => {
    const body: Spec[] = [
      { tag: 'details', children: [{ ...p('sum'), tag: 'summary' }, p('body', [p('leaf')])] },
    ];
    const dom = synthetic(body);
    const nodes = dom.documents[0]?.nodes;
    const index = (nodes?.attributes ?? []).findIndex((a) =>
      a.map((k) => dom.strings[k]).includes('body'),
    );
    const { snapshot } = syntheticTree(body, {
      rootBackendNodeId: nodes?.backendNodeId?.[index] ?? -1,
    });
    expect(snapshot.root).toMatchObject({ testId: 'body', visible: false, text: null });
    expect(snapshot.root.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(snapshot.root.children[0]).toMatchObject({ testId: 'leaf', visible: false });
  });
});

describe('content-visibility: auto content never laid out, accessibility mode on (P0-27k)', () => {
  const state = (dom: CdpCaptureSnapshot) =>
    Object.fromEntries(
      all(build({ dom, ax: [] }).snapshot.root)
        .filter((n) => n.testId !== null)
        .map((n) => [n.testId, { text: n.text, visible: n.visible, width: n.bounds.width }]),
    );
  const section = (laid: boolean | 'never'): Spec => ({
    tag: 'section',
    cv: 'auto',
    attrs: { 'data-testid': 'cv' },
    children: [
      { ...p('cv-h'), laid },
      { ...p('cv-scroll'), laid, overflow: 'auto' },
    ],
  });
  const textOnly: Spec = {
    tag: 'section',
    cv: 'auto',
    attrs: { 'data-testid': 'cv-text' },
    text: 'only text',
  };

  it('gives it no text, as find does and as without the accessibility mode', () => {
    for (const scrollY of [0, 120]) {
      const never = synthetic([section('never')], scrollY);
      const absent = synthetic([section(false)], scrollY);
      const expected = {
        cv: { text: null, visible: true, width: 100 },
        'cv-h': { text: null, visible: false, width: 0 },
        'cv-scroll': { text: null, visible: false, width: 0 },
      };
      expect(state(never)).toEqual(expected);
      expect(state(absent)).toEqual(expected);
      // Never laid out, so nothing scrolls there and nothing is measured (which would lay it out).
      expect(scrollCandidates(never)).toEqual([]);
    }
  });

  it('treats a text-only auto element the same way', () => {
    const dom = synthetic([{ ...textOnly, textLaid: 'never' }], 120);
    expect(state(dom)).toEqual({ 'cv-text': { text: null, visible: true, width: 100 } });
    expect(state(synthetic([textOnly]))).toEqual({
      'cv-text': { text: 'only text', visible: true, width: 100 },
    });
  });

  it('keeps content that was laid out, now or before (stale layout)', () => {
    const dom = synthetic([section(true)]);
    expect(state(dom)).toEqual({
      cv: { text: null, visible: true, width: 100 },
      'cv-h': { text: 'cv-h', visible: true, width: 100 },
      'cv-scroll': { text: 'cv-scroll', visible: true, width: 100 },
    });
    expect(scrollCandidates(dom)).toHaveLength(1);
    // Empty boxes away from the viewport's top-left corner were laid out: kept as they are.
    const corner = synthetic([section('never')]);
    const doc = corner.documents[0];
    if (doc === undefined) throw new Error('no document');
    const scrolled = { ...corner, documents: [{ ...doc, scrollOffsetY: 120 }] };
    expect(state(scrolled)).toMatchObject({ 'cv-h': { text: 'cv-h' } });
    expect(scrollCandidates(scrolled)).toHaveLength(1);
  });
});
