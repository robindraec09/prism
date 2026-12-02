import { describe, expect, it } from 'vitest';

import {
  buildPartialSnapshot,
  candidateState,
  chainRoles,
  pickAxNode,
  textFlags,
  type ChainNode,
} from './partial.js';
import type { CdpAxNode } from './tree.js';

const viewport = { width: 800, height: 600, clientWidth: 785, clientHeight: 600, scale: 1 };
const ax = (backend: number, role: string, extra: Partial<CdpAxNode> = {}): CdpAxNode => ({
  nodeId: String(backend),
  ignored: false,
  backendDOMNodeId: backend,
  role: { value: role },
  name: { value: '' },
  ...extra,
});

/** document > ul > div (a list item by context), and a tablist > button (a tab). */
const chain: ChainNode[] = [
  {
    facts: { d: 1, c: 2, sw: 800, sh: 2000 },
    backendNodeId: 1,
    ax: ax(1, 'RootWebArea', { name: { value: 'Shop' } }),
  },
  {
    facts: { p: 0, i: 0, c: 3, t: 'ul', b: [0, 0, 100, 60], r: true, vis: 'visible' },
    backendNodeId: 2,
    ax: ax(2, 'list'),
  },
  {
    facts: { p: 1, i: 2, c: 0, t: 'div', b: [0, 40, 100, 20], r: true, vis: 'visible' },
    backendNodeId: 3,
    ax: undefined,
  },
  {
    facts: {
      p: 0,
      i: 1,
      c: 1,
      t: 'div',
      a: [['role', 'tablist']],
      b: [0, 0, 1, 1],
      r: true,
      vis: 'visible',
    },
    backendNodeId: 4,
    ax: ax(4, 'tablist'),
  },
  {
    facts: { p: 3, i: 0, c: 0, t: 'button', b: [0, 0, 1, 1], r: true, vis: 'visible' },
    backendNodeId: 5,
    ax: ax(5, 'button', { name: { value: ' Tab  one ' } }),
  },
  {
    facts: {
      p: 3,
      i: 1,
      c: 0,
      t: 'input',
      a: [['type', 'password']],
      iv: '',
      b: [0, 0, 1, 1],
      r: true,
      vis: 'visible',
    },
    backendNodeId: 6,
    ax: ax(6, 'textbox'),
  },
];

describe('chainRoles', () => {
  it('derives listitem and tab from the parent, and the document role', () => {
    expect(chainRoles(chain)).toEqual([
      'document',
      'list',
      'listitem',
      'tablist',
      'tab',
      'textbox',
    ]);
  });
});

describe('textFlags', () => {
  it('asks no text for the document and form fields, the subtree for name-from-content roles', () => {
    expect(textFlags(chain, chainRoles(chain))).toEqual([-1, 0, 0, 0, 1, -1]);
  });
});

describe('pickAxNode', () => {
  it('prefers the non-ignored node of that DOM node, and drops ignored ones', () => {
    const ignored = { nodeId: 'i', ignored: true, backendDOMNodeId: 7 };
    expect(pickAxNode([ignored, ax(7, 'button'), ax(8, 'link')], 7)?.role?.value).toBe('button');
    expect(pickAxNode([ignored], 7)).toBeUndefined();
    expect(pickAxNode([ax(8, 'link')], 7)).toBeUndefined();
  });
});

describe('candidateState', () => {
  const vp = { clientWidth: 100, clientHeight: 100 };
  it('applies the snapshot rules for visible, onScreen and enabled', () => {
    expect(candidateState({ t: 'a', b: [0, 0, 10, 10], r: true, vis: 'visible' }, vp)).toEqual({
      visible: true,
      onScreen: true,
      enabled: true,
    });
    expect(
      candidateState({ t: 'a', b: [0, 200, 10, 10], r: true, vis: 'visible' }, vp).onScreen,
    ).toBe(false);
    expect(candidateState({ t: 'a', b: [0, 0, 10, 10], r: true, vis: 'hidden' }, vp).visible).toBe(
      false,
    );
    expect(candidateState({ t: 'a', b: [0, 0, 0, 0], r: false }, vp).visible).toBe(false);
    expect(candidateState({ t: 'button', da: true, b: [0, 0, 1, 1], r: true }, vp).enabled).toBe(
      false,
    );
    expect(candidateState({ t: 'div', da: true, b: [0, 0, 1, 1], r: true }, vp).enabled).toBe(true);
    expect(candidateState({ t: 'div', ad: true, b: [0, 0, 1, 1], r: true }, vp).enabled).toBe(
      false,
    );
    const disabledAx = ax(9, 'button', {
      properties: [{ name: 'disabled', value: { value: true } }],
    });
    expect(candidateState({ t: 'button', b: [0, 0, 1, 1], r: true }, vp, disabledAx).enabled).toBe(
      false,
    );
    expect(candidateState({ d: 1 }, vp)).toEqual({ visible: true, onScreen: true, enabled: true });
  });

  it('takes enabled from the page when it is certain, else from the accessibility node', () => {
    const box = { t: 'button', b: [0, 0, 1, 1], r: true } as const;
    const disabledAx = ax(9, 'button', {
      properties: [{ name: 'disabled', value: { value: true } }],
    });
    expect(candidateState({ ...box, en: 1 }, vp).enabled).toBe(true);
    expect(candidateState({ ...box, en: 0 }, vp).enabled).toBe(false);
    expect(candidateState({ ...box, en: null }, vp, disabledAx).enabled).toBe(false);
    expect(candidateState({ ...box, en: null }, vp, ax(9, 'button')).enabled).toBe(true);
  });
});

describe('buildPartialSnapshot', () => {
  it('builds entries with paths, counts, parents and masked passwords', () => {
    const roles = chainRoles(chain);
    const { built, matches } = buildPartialSnapshot({
      chain,
      roles,
      texts: [null, null, 'Row 3', null, 'Tab one', null],
      matches: [2, 4, 5],
      viewport,
      snapshotId: 'abc.s-9',
      capturedAt: '2026-11-30T00:00:00.000Z',
      context: 'web:T',
      testIdAttribute: 'data-testid',
      searched: 4321,
    });
    expect(built.snapshot).toMatchObject({
      snapshotId: 'abc.s-9',
      nodeCount: 4321,
      truncated: false,
    });
    expect(built.snapshot.root).toMatchObject({ role: 'document', name: 'Shop', scrollable: true });
    expect(matches.map((m) => [m.node.role, m.path, m.childCount, m.siblingCount])).toEqual([
      ['listitem', [0, 2], 0, 3],
      ['tab', [1, 0], 0, 1],
      ['textbox', [1, 1], 0, 1],
    ]);
    expect(matches[0]?.node).toMatchObject({ text: 'Row 3', name: null, children: [] });
    expect(matches[1]?.node.name).toBe('Tab one');
    expect(matches[2]?.node).toMatchObject({ password: true, value: null, text: null });
    expect(built.entries.get(matches[0]?.parentId ?? '')?.node.role).toBe('list');
  });

  it('builds an empty snapshot with a childless document root', () => {
    const { built, matches } = buildPartialSnapshot({
      chain: [],
      roles: [],
      texts: [],
      matches: [],
      viewport,
      snapshotId: 'abc.s-1',
      capturedAt: '2026-11-30T00:00:00.000Z',
      context: 'web:T',
      testIdAttribute: 'data-testid',
      searched: 10,
    });
    expect(matches).toEqual([]);
    expect(built.entries.size).toBe(0);
    expect(built.snapshot.root).toMatchObject({ role: 'document', children: [] });
  });
});
