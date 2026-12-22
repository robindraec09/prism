import { describe, expect, it } from 'vitest';
import { hitTest, intersect, isTransparent, nearestTestId, visibleFrame } from './hittest.js';
import { n } from './test-tree.test-helper.js';

describe('provisional iOS hit test (protocol.md §9.2)', () => {
  it('intersects rectangles', () => {
    expect(
      intersect({ x: 0, y: 0, width: 10, height: 10 }, { x: 5, y: 5, width: 10, height: 10 }),
    ).toEqual({ x: 5, y: 5, width: 5, height: 5 });
    expect(
      intersect({ x: 0, y: 0, width: 5, height: 5 }, { x: 5, y: 0, width: 5, height: 5 }),
    ).toBeUndefined();
  });

  it('later siblings are in front, and transparent containers are skipped', () => {
    const content = n('button', [16, 50, 361, 100], { testId: 'content' });
    const bar = n('toolbar', [0, 47, 393, 44], { testId: 'bar' });
    const app = n('application', [0, 0, 393, 852], { name: 'App' }, [
      n('window', [0, 0, 393, 852], {}, [n('generic', [0, 0, 393, 852], {}, [content]), bar]),
    ]);
    const root = n('screen', [0, 0, 393, 852], {}, [app]);
    expect(hitTest(root, { x: 100, y: 60 })?.node.testId).toBe('bar');
    expect(hitTest(root, { x: 100, y: 120 })?.node.testId).toBe('content');
    // The bar listed first: the provisional rule wrongly picks the content (§9.2 known gap).
    const swapped = n('screen', [0, 0, 393, 852], {}, [
      n('application', [0, 0, 393, 852], { name: 'App' }, [
        n('window', [0, 0, 393, 852], {}, [bar, n('generic', [0, 0, 393, 852], {}, [content])]),
      ]),
    ]);
    expect(hitTest(swapped, { x: 100, y: 60 })?.node.testId).toBe('content');
    // Outside every labelled element: the labelled application catches it.
    expect(hitTest(root, { x: 5, y: 800 })?.node.role).toBe('application');
    expect(isTransparent(n('generic', [0, 0, 1, 1]))).toBe(true);
    expect(isTransparent(n('generic', [0, 0, 1, 1], { testId: 'x' }))).toBe(false);
    expect(isTransparent(n('button', [0, 0, 1, 1]))).toBe(false);
  });

  it('clips frames to scrollable ancestors', () => {
    const row = n('listitem', [0, 300, 393, 44], { name: 'Row 9' });
    const table = n('list', [0, 100, 393, 150], { scrollable: true }, [row]);
    const under = n('button', [0, 280, 393, 100], { testId: 'under' });
    const root = n('screen', [0, 0, 393, 852], {}, [under, table]);
    expect(visibleFrame(row, [root, table])).toBeUndefined();
    expect(hitTest(root, { x: 50, y: 310 })?.node.testId).toBe('under');
  });

  it('names the nearest identified ancestor', () => {
    const label = n('text', [0, 0, 10, 10], { name: 'First' });
    const tab = n('tab', [0, 0, 10, 10], { name: 'First' }, [label]);
    const bar = n('tablist', [0, 0, 100, 10], { testId: 'fixture.tabbar' }, [tab]);
    const root = n('screen', [0, 0, 100, 100], {}, [bar]);
    const hit = hitTest(root, { x: 5, y: 5 });
    expect(hit?.node).toBe(label);
    expect(nearestTestId(hit)).toBe('fixture.tabbar');
    expect(nearestTestId(undefined)).toBeUndefined();
    expect(hitTest(root, { x: 50, y: 50 })).toBeUndefined();
  });
});
