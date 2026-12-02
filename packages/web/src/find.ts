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
 * - `snapshot`: matched by a field equality of the normalised tree (`testId`); the driver
 *   evaluates it in the page with the snapshot's rules, or on a full snapshot as a fallback.
 * - `core`: not resolved here; the driver answers `unsupported` and core's locator engine
 *   (P0-04) matches on {@link DriverSession.tree} instead. That keeps one canonical
 *   implementation of `role`, `text`, `label`, `and`, `or` and `within` (§3.2).
 *
 * @param locator - A resolved locator.
 * @returns Where it is resolved.
 *
 * @example
 * ```ts
 * import { locatorStrategy } from './find.js'; // internal module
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
 * Page function that evaluates a `css` or `xpath` locator with `this` as the context: the
 * document, or the scope element of a scoped find. Called with `Runtime.callFunctionOn` and
 * arguments `(kind, query)`; returns the matching elements in document order. XPath results
 * outside the scope (an absolute `//…` path) are dropped by the driver afterwards.
 */
export const BROWSER_QUERY_SOURCE = String.raw`function (kind, query) {
  if (kind === 'css') return Array.from(this.querySelectorAll(query));
  const doc = this.ownerDocument || this;
  const result = doc.evaluate(query, this, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
  const out = [];
  for (let i = 0; i < result.snapshotLength; i++) out.push(result.snapshotItem(i));
  return out;
}`;

function passesFilter(
  node: Pick<UiNode, 'visible' | 'enabled' | 'onScreen'>,
  filter: LocatorFilter | undefined,
): boolean {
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
 * @param childCount - Its number of children; default `node.children.length` (a partial
 *   snapshot's nodes have no `children`, so it passes the entry's count).
 * @returns The node without children.
 */
export function toMatchedNode(node: UiNode, childCount = node.children.length): MatchedNode {
  const { children: _children, ...rest } = node;
  return { ...rest, childCount };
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
  const match: NodeMatch = {
    node: toMatchedNode(entry.node, entry.childCount),
    path: entry.path,
    siblingCount: entry.siblingCount,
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
 * import { toFindResult, type BuiltSnapshot } from './find.js'; // internal module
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
  const matches = selectMatches(candidates, locator, (entry) => entry.node);
  return findResultOf(built, matches.slice(0, options.max ?? 20), matches.length, options);
}

/**
 * Applies a locator's `filter`, then its `nth`, to candidates in document order.
 *
 * @param candidates - Candidates in document order.
 * @param locator - The locator (for `filter` and `nth`).
 * @param stateOf - The `visible`, `enabled` and `onScreen` state of a candidate.
 * @returns The selected candidates: all that pass the filter, or the `nth` of them.
 *
 * @example
 * ```ts
 * import { selectMatches } from './find.js'; // internal module
 *
 * const states = [{ visible: false, enabled: true, onScreen: false }, { visible: true, enabled: true, onScreen: true }];
 * selectMatches(states, { kind: 'css', selector: 'a', filter: { visible: true } }, (s) => s); // [states[1]]
 * ```
 */
export function selectMatches<T>(
  candidates: readonly T[],
  locator: ResolvedLocator,
  stateOf: (candidate: T) => Pick<UiNode, 'visible' | 'enabled' | 'onScreen'>,
): T[] {
  const passing = candidates.filter((candidate) =>
    passesFilter(stateOf(candidate), locator.filter),
  );
  if (locator.nth === undefined) return passing;
  const picked = passing.at(locator.nth);
  return picked === undefined ? [] : [picked];
}

/**
 * The {@link FindResult} for matches already selected (filtered, `nth` applied and cut to
 * `max`).
 *
 * @param built - The snapshot the matches belong to.
 * @param matches - At most `max` entries, in document order.
 * @param total - Matches before the `max` cut.
 * @param options - `ancestors`.
 * @returns The find result.
 */
export function findResultOf(
  built: BuiltSnapshot,
  matches: readonly NodeEntry[],
  total: number,
  options: { readonly ancestors?: boolean },
): FindResult {
  return {
    snapshotId: built.snapshot.snapshotId,
    matches: matches.map((entry) => buildMatch(built, entry, options.ancestors === true)),
    total,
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
