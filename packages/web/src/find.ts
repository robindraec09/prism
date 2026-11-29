import {
  PrismError,
  type Ancestor,
  type FindResult,
  type LocatorFilter,
  type MatchedNode,
  type NodeMatch,
  type ResolvedLocator,
  type UiNode,
} from '@prismtest/core';

import type { BuiltSnapshot, NodeEntry } from './tree.js';

/**
 * How the driver resolves a locator kind:
 *
 * - `browser`: the browser evaluates it on the DOM (`css`, `xpath`, protocol.md §3.2). This is
 *   the driver's permanent job.
 * - `snapshot`: matched on the driver's own snapshot by a field equality (`testId`).
 * - `core`: not resolved here; the driver answers `unsupported` and core's locator engine
 *   (P0-04) matches on {@link DriverSession.tree} instead. That keeps one canonical
 *   implementation of `role`, `text`, `label`, `and`, `or` and `within` (§3.2).
 *
 * @param locator - A resolved locator.
 * @returns Where it is resolved.
 *
 * @example
 * ```ts
 * import { locatorStrategy } from '@prismtest/web';
 *
 * locatorStrategy({ kind: 'css', selector: 'button' }); // 'browser'
 * locatorStrategy({ kind: 'role', role: 'button' }); // 'core'
 * ```
 */
export function locatorStrategy(locator: ResolvedLocator): 'browser' | 'snapshot' | 'core' {
  switch (locator.kind) {
    case 'css':
    case 'xpath':
      return 'browser';
    case 'testId':
      return 'snapshot';
    default:
      return 'core';
  }
}

/**
 * The `unsupported` error for locator kinds that core resolves (P0-04).
 *
 * @param kind - The locator kind.
 * @returns A `PrismError` with code `unsupported`.
 */
export function unsupportedLocator(kind: string): PrismError {
  return new PrismError({
    code: 'unsupported',
    message:
      kind === 'native'
        ? 'native locators work only in native app contexts; this is a web page. Use by.css(), by.role() or by.testId().'
        : `The Chromium driver does not resolve ${kind} locators itself; core matches them on tree() (protocol.md §3.2).`,
    details: { kind },
  });
}

/**
 * JavaScript expression that evaluates a `css` or `xpath` locator in the page and returns an
 * array of matching elements in document order.
 *
 * @param locator - A `css` or `xpath` locator.
 * @returns The expression for `Runtime.evaluate`.
 *
 * @example
 * ```ts
 * import { browserQueryExpression } from '@prismtest/web';
 *
 * browserQueryExpression({ kind: 'css', selector: 'button.primary' });
 * ```
 */
export function browserQueryExpression(
  locator: Extract<ResolvedLocator, { kind: 'css' | 'xpath' }>,
): string {
  if (locator.kind === 'css') {
    return `Array.from(document.querySelectorAll(${JSON.stringify(locator.selector)}))`;
  }
  return `(() => {
    const r = document.evaluate(${JSON.stringify(locator.expr)}, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    const out = [];
    for (let i = 0; i < r.snapshotLength; i++) out.push(r.snapshotItem(i));
    return out;
  })()`;
}

function passesFilter(node: UiNode, filter: LocatorFilter | undefined): boolean {
  if (filter === undefined) return true;
  if (filter.visible !== undefined && node.visible !== filter.visible) return false;
  if (filter.enabled !== undefined && node.enabled !== filter.enabled) return false;
  if (filter.onScreen !== undefined && node.onScreen !== filter.onScreen) return false;
  return true;
}

/**
 * A snapshot node as a find match: no `children`, with `childCount` (protocol.md §2.2).
 *
 * @param node - A snapshot node.
 * @returns The node without children.
 */
export function toMatchedNode(node: UiNode): MatchedNode {
  const { children, ...rest } = node;
  return { ...rest, childCount: children.length };
}

/**
 * Builds a find match for a snapshot node, with its path and, optionally, its ancestors
 * (protocol.md §10.1).
 *
 * @param built - The snapshot the node belongs to.
 * @param entry - The node's entry.
 * @param withAncestors - Include the root-to-parent chain.
 * @returns The match.
 */
export function buildMatch(
  built: BuiltSnapshot,
  entry: NodeEntry,
  withAncestors: boolean,
): NodeMatch {
  const parent = entry.parentId === undefined ? undefined : built.entries.get(entry.parentId);
  const match: NodeMatch = {
    node: toMatchedNode(entry.node),
    path: entry.path,
    siblingCount: parent === undefined ? 1 : parent.node.children.length,
  };
  if (!withAncestors) return match;
  const chain: Ancestor[] = [];
  for (let id = entry.parentId; id !== undefined; ) {
    const ancestor = built.entries.get(id);
    if (ancestor === undefined) break;
    chain.unshift({
      role: ancestor.node.role,
      nativeType: ancestor.node.nativeType,
      testId: ancestor.node.testId,
      name: ancestor.node.name,
      index: ancestor.path.at(-1) ?? 0,
    });
    id = ancestor.parentId;
  }
  return { ...match, ancestors: chain };
}

/**
 * Turns candidate nodes (in document order) into a {@link FindResult}: applies the locator's
 * `filter` and `nth`, then `max`.
 *
 * @param built - The snapshot the candidates belong to.
 * @param candidates - Matching entries before filtering, in document order.
 * @param locator - The locator (for `filter` and `nth`).
 * @param options - `max` (default 20) and `ancestors`.
 * @returns The find result.
 *
 * @example
 * ```ts
 * import { toFindResult, type BuiltSnapshot } from '@prismtest/web';
 *
 * declare const built: BuiltSnapshot;
 * const all = [...built.entries.values()].filter((e) => e.node.role === 'button');
 * toFindResult(built, all, { kind: 'css', selector: 'button', nth: 0 }, {});
 * ```
 */
export function toFindResult(
  built: BuiltSnapshot,
  candidates: readonly NodeEntry[],
  locator: ResolvedLocator,
  options: { readonly max?: number; readonly ancestors?: boolean },
): FindResult {
  let matches = candidates.filter((entry) => passesFilter(entry.node, locator.filter));
  if (locator.nth !== undefined) {
    const picked = matches.at(locator.nth);
    matches = picked === undefined ? [] : [picked];
  }
  const max = options.max ?? 20;
  return {
    snapshotId: built.snapshot.snapshotId,
    matches: matches
      .slice(0, max)
      .map((entry) => buildMatch(built, entry, options.ancestors === true)),
    total: matches.length,
    truncated: built.snapshot.truncated,
    searched: built.snapshot.nodeCount,
    ...(built.snapshot.idle === undefined ? {} : { idle: built.snapshot.idle }),
  };
}

/**
 * Snapshot entries whose `testId` equals `value` (protocol.md §3.1), in document order.
 *
 * @param built - The snapshot.
 * @param value - The test ID.
 * @returns Matching entries.
 */
export function matchTestId(built: BuiltSnapshot, value: string): NodeEntry[] {
  return [...built.entries.values()].filter((entry) => entry.node.testId === value);
}
