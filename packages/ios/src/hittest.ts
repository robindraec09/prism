import type { Point, Rect, UiNode } from './protocol.js';

/**
 * The provisional iOS hit test of protocol.md §9.2, on a normalised tree, so P0-10 can compare
 * it with where UIKit really delivers a touch. The runner will run the same rule on its
 * per-action snapshot (phase 1); the normalised tree keeps XCTest's snapshot order, frames,
 * labels, identifiers and `scrollable`, which is everything the rule reads.
 */

/** Intersection of two rectangles, or `undefined` when they do not overlap. */
export function intersect(a: Rect, b: Rect): Rect | undefined {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= x || bottom <= y) return undefined;
  return { x, y, width: right - x, height: bottom - y };
}

/** Half-open containment: the right and bottom edges are outside. */
export function contains(r: Rect, p: Point): boolean {
  return p.x >= r.x && p.x < r.x + r.width && p.y >= r.y && p.y < r.y + r.height;
}

/**
 * The element's frame clipped to the frames of all its scrollable ancestors (§9.2).
 *
 * @example
 * ```ts
 * visibleFrame(row, [screen, app, window, table]); // row ∩ table
 * ```
 */
export function visibleFrame(node: UiNode, ancestors: readonly UiNode[]): Rect | undefined {
  let r: Rect | undefined = node.bounds;
  for (const a of ancestors) {
    if (!a.scrollable || r === undefined) continue;
    r = intersect(r, a.bounds);
  }
  return r;
}

const CONTAINER_ROLES = new Set(['screen', 'application', 'window', 'generic', 'group']);

/**
 * A transparent container: role `application`, `window`, `generic` or `group` (and the synthetic
 * `screen`) with neither a label (`name`) nor an identifier (`testId`). The hit test skips it.
 */
export function isTransparent(node: UiNode): boolean {
  return CONTAINER_ROLES.has(node.role) && node.name === null && node.testId === null;
}

export interface HitTestResult {
  node: UiNode;
  ancestors: UiNode[];
  /** Pre-order index of the node in the snapshot. */
  index: number;
}

/**
 * Topmost element at P by the provisional rule: walk the snapshot in reverse pre-order (later
 * siblings and descendants are in front) and return the first non-transparent element whose
 * visible frame contains P.
 *
 * @example
 * ```ts
 * const hit = hitTest(snapshot.root, { x: 100, y: 70 });
 * console.log(hit?.node.testId);
 * ```
 */
export function hitTest(root: UiNode, p: Point): HitTestResult | undefined {
  const order: HitTestResult[] = [];
  const visit = (node: UiNode, ancestors: UiNode[]): void => {
    order.push({ node, ancestors, index: order.length });
    const next = [...ancestors, node];
    for (const c of node.children) visit(c, next);
  };
  visit(root, []);
  for (let i = order.length - 1; i >= 0; i--) {
    const entry = order[i];
    if (entry === undefined || isTransparent(entry.node)) continue;
    const frame = visibleFrame(entry.node, entry.ancestors);
    if (frame !== undefined && contains(frame, p)) return entry;
  }
  return undefined;
}

/**
 * The identifier the fixture's touch recorder would report for a node: its own `testId`, else
 * the nearest ancestor's, else `undefined`.
 */
export function nearestTestId(hit: HitTestResult | undefined): string | undefined {
  if (hit === undefined) return undefined;
  if (hit.node.testId !== null) return hit.node.testId;
  for (let i = hit.ancestors.length - 1; i >= 0; i--) {
    const id = hit.ancestors[i]?.testId;
    if (id !== null && id !== undefined) return id;
  }
  return undefined;
}
