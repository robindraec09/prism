import type { Rect, Snapshot, UiNode } from './protocol.js';

let ids = 0;

/** A normalised node with defaults, for tests. */
export function n(
  role: string,
  bounds: [number, number, number, number],
  extra: Partial<UiNode> = {},
  children: UiNode[] = [],
): UiNode {
  const [x, y, width, height] = bounds;
  const r: Rect = { x, y, width, height };
  return {
    id: `n${ids++}`,
    role,
    name: null,
    text: null,
    value: null,
    testId: null,
    nativeType: 'XCUIElementTypeOther',
    bounds: r,
    visible: width > 0 && height > 0,
    onScreen: true,
    enabled: true,
    focused: false,
    selected: false,
    checked: null,
    scrollable: false,
    password: false,
    webContent: false,
    context: 'native',
    children,
    ...extra,
  };
}

export function snap(root: UiNode, width = 393, height = 852): Snapshot {
  return {
    snapshotId: 'abcdefgh.s-1',
    capturedAt: '2026-12-22T00:00:00.000Z',
    platform: 'ios',
    screen: { width, height, scale: 3, rotation: 0, orientation: 'portrait' },
    root,
    nodeCount: 0,
    truncated: false,
  };
}
