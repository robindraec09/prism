import { readFileSync } from 'node:fs';

import type { ResolvedLocator } from '@prismtest/core';
import { describe, expect, it } from 'vitest';

import {
  BROWSER_QUERY_SOURCE,
  buildMatch,
  locatorStrategy,
  matchTestId,
  toFindResult,
  toMatchedNode,
  unsupportedLocator,
} from './find.js';
import { buildSnapshot, type CdpAxNode, type CdpCaptureSnapshot, type Viewport } from './tree.js';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/fixture-page.cdp.json', import.meta.url), 'utf8'),
) as { viewport: Viewport; dom: CdpCaptureSnapshot; ax: CdpAxNode[] };

const built = buildSnapshot({
  dom: fixture.dom,
  ax: fixture.ax,
  viewport: fixture.viewport,
  snapshotId: 'abcdefgh.s-1',
  capturedAt: '2026-11-30T10:00:00.000Z',
  context: 'web:TARGET1',
  idle: { settled: true, waitedMs: 50 },
});
if (built === undefined) throw new Error('no snapshot');
const buttons = [...built.entries.values()].filter((e) => e.node.role === 'button');

describe('locatorStrategy', () => {
  it('lets the browser evaluate css and xpath, the snapshot match testId, and core the rest', () => {
    expect(locatorStrategy({ kind: 'css', selector: 'a' })).toBe('browser');
    expect(locatorStrategy({ kind: 'xpath', expr: '//a' })).toBe('browser');
    expect(locatorStrategy({ kind: 'testId', value: 'x' })).toBe('snapshot');
    const coreKinds: ResolvedLocator[] = [
      { kind: 'role', role: 'button' },
      { kind: 'text', text: 'x' },
      { kind: 'label', text: 'x' },
      { kind: 'and', of: [{ kind: 'css', selector: 'a' }] },
      { kind: 'or', of: [{ kind: 'css', selector: 'a' }] },
      {
        kind: 'within',
        scope: { kind: 'css', selector: 'a' },
        target: { kind: 'css', selector: 'b' },
      },
      { kind: 'native', engine: 'uiautomator', query: 'x' },
    ];
    for (const locator of coreKinds) expect(locatorStrategy(locator)).toBe('core');
  });

  it('explains unsupported kinds', () => {
    expect(unsupportedLocator('role')).toMatchObject({
      code: 'unsupported',
      details: { kind: 'role' },
    });
    expect(unsupportedLocator('native').message).toContain('native app contexts');
  });
});

describe('BROWSER_QUERY_SOURCE', () => {
  const query = new Function(`return (${BROWSER_QUERY_SOURCE});`)() as (
    this: unknown,
    kind: string,
    q: string,
  ) => unknown[];

  it('runs css with querySelectorAll on its context (document or scope element)', () => {
    const seen: string[] = [];
    const scope = {
      querySelectorAll: (q: string) => {
        seen.push(q);
        return ['a', 'b'];
      },
    };
    expect(query.call(scope, 'css', 'li > a')).toEqual(['a', 'b']);
    expect(seen).toEqual(['li > a']);
  });

  it('runs xpath with the context as the context node', () => {
    const calls: unknown[] = [];
    const doc = {
      evaluate: (...args: unknown[]) => {
        calls.push(args);
        return { snapshotLength: 1, snapshotItem: () => 'hit' };
      },
    };
    const scope = { ownerDocument: doc };
    const xpathResult = { ORDERED_NODE_SNAPSHOT_TYPE: 7 };
    Object.assign(globalThis, { XPathResult: xpathResult });
    try {
      expect(query.call(scope, 'xpath', './/a')).toEqual(['hit']);
    } finally {
      delete (globalThis as Record<string, unknown>)['XPathResult'];
    }
    expect((calls[0] as unknown[])[0]).toBe('.//a');
    expect((calls[0] as unknown[])[1]).toBe(scope);
  });
});

describe('matchTestId', () => {
  it('matches the testId field exactly, including inside shadow roots', () => {
    expect(matchTestId(built, 'shadow-btn').map((e) => e.node.text)).toEqual(['In shadow']);
    expect(matchTestId(built, 'emai')).toEqual([]);
  });
});

describe('toFindResult', () => {
  it('returns matches in document order with total, searched and idle', () => {
    const result = toFindResult(built, buttons, { kind: 'css', selector: 'button' }, {});
    expect(result.snapshotId).toBe('abcdefgh.s-1');
    expect(result.total).toBe(buttons.length);
    expect(result.matches.map((m) => m.node.id)).toEqual(buttons.map((b) => b.node.id));
    expect(result.searched).toBe(built.snapshot.nodeCount);
    expect(result.truncated).toBe(false);
    expect(result.idle).toEqual({ settled: true, waitedMs: 50 });
  });

  it('applies filter, then nth (negative counts from the end)', () => {
    const visible = toFindResult(
      built,
      buttons,
      { kind: 'css', selector: 'button', filter: { visible: true } },
      {},
    );
    expect(visible.matches.every((m) => m.node.visible)).toBe(true);
    expect(visible.total).toBeLessThan(buttons.length);
    const last = toFindResult(built, buttons, { kind: 'css', selector: 'button', nth: -1 }, {});
    expect(last.total).toBe(1);
    expect(last.matches[0]?.node.id).toBe(buttons.at(-1)?.node.id);
    const outOfRange = toFindResult(
      built,
      buttons,
      { kind: 'css', selector: 'button', nth: 99 },
      {},
    );
    expect(outOfRange.total).toBe(0);
  });

  it('caps matches at max but counts them all', () => {
    const result = toFindResult(built, buttons, { kind: 'css', selector: 'button' }, { max: 2 });
    expect(result.matches).toHaveLength(2);
    expect(result.total).toBe(buttons.length);
  });

  it('adds ancestors only on request', () => {
    const plain = toFindResult(built, buttons.slice(0, 1), { kind: 'css', selector: 'button' }, {});
    expect(plain.matches[0]?.ancestors).toBeUndefined();
    const withAncestors = toFindResult(
      built,
      buttons.slice(0, 1),
      { kind: 'css', selector: 'button' },
      { ancestors: true },
    );
    expect(withAncestors.matches[0]?.ancestors?.map((a) => a.nativeType)).toEqual([
      '#document',
      'html',
      'body',
      'main',
    ]);
  });
});

describe('buildMatch', () => {
  it('gives path, siblingCount and root-first ancestors with indexes (§10.1)', () => {
    const save = matchTestId(built, 'save')[0];
    if (save === undefined) throw new Error('missing');
    const match = buildMatch(built, save, true);
    expect(match.path).toEqual(save.path);
    const parent = built.entries.get(save.parentId ?? '');
    expect(match.siblingCount).toBe(parent?.node.children.length);
    expect(match.ancestors?.[0]).toMatchObject({ role: 'document', index: 0 });
    expect(match.ancestors?.at(-1)).toMatchObject({ nativeType: 'main', index: save.path.at(-2) });
  });
});

describe('toMatchedNode', () => {
  it('drops children and adds childCount', () => {
    const save = matchTestId(built, 'save')[0];
    if (save === undefined) throw new Error('missing');
    const matched = toMatchedNode(save.node);
    expect('children' in matched).toBe(false);
    expect(matched.childCount).toBe(save.node.children.length);
    expect(matched.testId).toBe('save');
  });
});
