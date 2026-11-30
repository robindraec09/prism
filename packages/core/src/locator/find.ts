import type { DriverSession, FindOptions, TreeOptions } from '../driver/driver.js';
import { PrismError, isPrismError } from '../driver/errors.js';
import type { Locator } from '../driver/locator.js';
import type {
  FindResult,
  Idle,
  NodeFingerprint,
  NodeRef,
  UiNode,
  UiNodeBase,
  UiSnapshot,
} from '../driver/tree.js';
import {
  findInSnapshot,
  firstNativeUnresolvable,
  isHostResolvable,
  nonHostLocatorError,
  unresolvableError,
  wantsWebContent,
} from './match.js';
import { platformBranchFor, resolvePlatform } from './platform.js';

/** Where a node was and what it looked like, for re-resolution (protocol.md §7.2). */
interface Remembered {
  readonly path: readonly number[];
  readonly fingerprint: NodeFingerprint;
}

type Lookup = (nodeId: string) => Remembered | undefined;

/** Snapshots `findElements` remembers per session, like the agent's `snapshotRetain` default. */
const RETAIN = 4;
const memory = new WeakMap<DriverSession, Map<string, Lookup>>();

function fingerprintOf(node: UiNodeBase): NodeFingerprint {
  return {
    role: node.role,
    testId: node.testId,
    nativeType: node.nativeType,
    text: node.text,
    name: node.name,
  };
}

function sameFingerprint(a: NodeFingerprint, b: NodeFingerprint): boolean {
  return (
    a.role === b.role &&
    a.testId === b.testId &&
    a.nativeType === b.nativeType &&
    a.text === b.text &&
    a.name === b.name
  );
}

function remember(session: DriverSession, snapshotId: string, lookup: Lookup): void {
  let bySnapshot = memory.get(session);
  if (bySnapshot === undefined) {
    bySnapshot = new Map();
    memory.set(session, bySnapshot);
  }
  bySnapshot.delete(snapshotId);
  bySnapshot.set(snapshotId, lookup);
  while (bySnapshot.size > RETAIN) {
    const oldest = bySnapshot.keys().next().value;
    if (oldest === undefined) break;
    bySnapshot.delete(oldest);
  }
}

function rememberSnapshot(session: DriverSession, snapshot: UiSnapshot): void {
  let index: Map<string, Remembered> | undefined;
  remember(session, snapshot.snapshotId, (nodeId) => {
    if (index === undefined) {
      const built = new Map<string, Remembered>();
      const walk = (node: UiNode, path: readonly number[]): void => {
        built.set(node.id, { path, fingerprint: fingerprintOf(node) });
        node.children.forEach((child, i) => walk(child, [...path, i]));
      };
      walk(snapshot.root, []);
      index = built;
    }
    return index.get(nodeId);
  });
}

function rememberResult(session: DriverSession, result: FindResult): void {
  const byId = new Map<string, Remembered>(
    result.matches.map((m) => [m.node.id, { path: m.path, fingerprint: fingerprintOf(m.node) }]),
  );
  remember(session, result.snapshotId, (nodeId) => byId.get(nodeId));
}

function nodeById(root: UiNode, id: string): UiNode | undefined {
  if (root.id === id) return root;
  for (const child of root.children) {
    const found = nodeById(child, id);
    if (found !== undefined) return found;
  }
  return undefined;
}

function nodeAtPath(root: UiNode, path: readonly number[]): UiNode | undefined {
  let node: UiNode | undefined = root;
  for (const i of path) node = node?.children[i];
  return node;
}

/**
 * Maps a scope taken from an earlier snapshot to the same node in `fresh`
 * (protocol.md §7.2): by ID when the session has `tree.persistentIds`, else
 * by child-index path; then the fingerprint must still match.
 */
function reresolveScope(session: DriverSession, scope: NodeRef, fresh: UiSnapshot): NodeRef {
  if (scope.snapshotId === fresh.snapshotId) return scope;
  const lookup = memory.get(session)?.get(scope.snapshotId);
  if (lookup === undefined) {
    throw new PrismError({
      code: 'stale-snapshot',
      message:
        `scope refers to snapshot ${scope.snapshotId}, which is not one of the last ${RETAIN} snapshots ` +
        `findElements returned for this session, so node ${scope.nodeId} cannot be found again in snapshot ` +
        `${fresh.snapshotId}. Find the scope node again and pass the new reference.`,
      details: { scope, snapshotId: fresh.snapshotId },
    });
  }
  const before = lookup(scope.nodeId);
  if (before === undefined) {
    throw new PrismError({
      code: 'stale-node',
      message: `scope node ${scope.nodeId} is not in snapshot ${scope.snapshotId}. Find the scope node again.`,
      details: { scope },
    });
  }
  const persistent = session.capabilities.has('tree.persistentIds');
  const now = persistent ? nodeById(fresh.root, scope.nodeId) : nodeAtPath(fresh.root, before.path);
  if (now === undefined) {
    throw new PrismError({
      code: 'stale-node',
      message:
        `scope node ${scope.nodeId} from snapshot ${scope.snapshotId} is gone in snapshot ${fresh.snapshotId} ` +
        `(looked up by ${persistent ? 'persistent ID' : `path [${before.path.join(', ')}]`}). Find the scope node again.`,
      details: { scope, expected: before.fingerprint },
    });
  }
  const actual = fingerprintOf(now);
  if (!sameFingerprint(before.fingerprint, actual)) {
    throw new PrismError({
      code: 'stale-node',
      message:
        `scope node ${scope.nodeId} from snapshot ${scope.snapshotId} now shows different content ` +
        `(${describeFingerprint(before.fingerprint)} became ${describeFingerprint(actual)}). Find the scope node again.`,
      details: { scope, expected: before.fingerprint, actual },
    });
  }
  return { snapshotId: fresh.snapshotId, nodeId: now.id };
}

function describeFingerprint(f: NodeFingerprint): string {
  const label = f.name ?? f.text ?? f.testId;
  return `${f.role}${label === null ? '' : ` ${JSON.stringify(label)}`}`;
}

/**
 * What {@link findElements} returns: a driver's or the host's `FindResult`,
 * or, when the driver answered `element-not-found` without saying which
 * snapshot it searched, an empty result with no `snapshotId`.
 *
 * @example
 * ```ts
 * import { by, findElements, type DriverSession, type FindElementsResult } from '@prismtest/core';
 *
 * declare const session: DriverSession;
 * const result: FindElementsResult = await findElements(session, by.text('OK'));
 * const first = result.matches[0];
 * if (result.snapshotId !== undefined && first !== undefined) {
 *   const ref = { snapshotId: result.snapshotId, nodeId: first.node.id };
 * }
 * ```
 */
export type FindElementsResult =
  | FindResult
  | (Omit<FindResult, 'snapshotId' | 'matches' | 'total'> & {
      readonly snapshotId?: undefined;
      readonly matches: readonly [];
      readonly total: 0;
    });

function isIdle(value: unknown): value is Idle {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Idle).settled === 'boolean' &&
    typeof (value as Idle).waitedMs === 'number'
  );
}

/** The snapshot a driver's `element-not-found` searched: `details.snapshotId`, else the nearest match's. */
function searchedSnapshot(details: Readonly<Record<string, unknown>>): string | undefined {
  if (typeof details['snapshotId'] === 'string') return details['snapshotId'];
  const nearest = details['nearest'];
  if (Array.isArray(nearest)) {
    const first: unknown = nearest[0];
    if (typeof first === 'object' && first !== null) {
      const id = (first as { snapshotId?: unknown }).snapshotId;
      if (typeof id === 'string') return id;
    }
  }
  return undefined;
}

function emptyResult(error: PrismError): FindElementsResult {
  const { searched, truncated, idle } = error.details;
  const snapshotId = searchedSnapshot(error.details);
  const common = {
    matches: [] as const,
    total: 0 as const,
    truncated: typeof truncated === 'boolean' ? truncated : false,
    searched: typeof searched === 'number' ? searched : 0,
    ...(isIdle(idle) ? { idle } : {}),
  };
  return snapshotId === undefined ? common : { ...common, snapshotId };
}

/**
 * Finds the nodes a locator matches in a live session, once (no waiting or
 * retrying; that is auto-wait's job). Phase 0 searches one context per
 * session: the page for web sessions, `native` for app sessions.
 *
 * 1. Picks the `platform` branch: `web` for web sessions, else the device
 *    platform (CORE-3).
 * 2. In a native session, fails at once for `css` and `xpath`: no driver can
 *    resolve them there.
 * 3. If the driver implements `find`, asks it. This is how `by.css` works:
 *    the web driver evaluates the selector in the browser. A driver's
 *    `element-not-found` becomes an empty result, as on the host path.
 * 4. If the driver has no `find`, or answers `unsupported`, and the locator
 *    is host-resolvable (`role`, `text`, `label`, `testId`, `and`, `or`,
 *    `within`), captures `session.tree()` and matches with
 *    {@link findInSnapshot} (protocol.md §3.2 fallback). Native `webContent`
 *    nodes are requested only when the locator sets `includeWebContent`. A
 *    `scope` from an earlier snapshot is found again in the new one by ID
 *    (with `tree.persistentIds`) or by path, and its fingerprint must match;
 *    `findElements` remembers the last 4 snapshots it returned per session.
 *
 * @param session - A driver session.
 * @param locator - Any locator, as built by `by.*`.
 * @param options - Same as the driver's `find` options; `settle`,
 *   `timeoutMs` and `signal` also apply to the fallback `tree()` call.
 * @returns The matches, in document order; `total: 0` when nothing matches.
 *   `snapshotId` is absent only when the driver's `element-not-found` did
 *   not name the searched snapshot.
 * @throws PrismError `unsupported` when the locator cannot be resolved in
 *   this session (for example `by.css` in a native app, or `by.css` with a
 *   driver that has no `find`); `stale-node` / `stale-snapshot` when `scope`
 *   cannot be found again; or any other error the driver raises.
 *
 * @example
 * ```ts
 * import { by, findElements, type DriverSession } from '@prismtest/core';
 *
 * declare const session: DriverSession;
 * const { total, matches } = await findElements(session, by.css('form button[type=submit]'), { max: 1 });
 * ```
 */
export async function findElements(
  session: DriverSession,
  locator: Locator,
  options: FindOptions = {},
): Promise<FindElementsResult> {
  const web = session.info.platform === 'web';
  const resolved = resolvePlatform(
    locator,
    web ? 'web' : platformBranchFor('native', session.info.platform),
  );
  const hostOk = isHostResolvable(resolved);

  if (!web) {
    const bad = firstNativeUnresolvable(resolved);
    if (bad !== undefined) throw unresolvableError(resolved, bad, false, 'session');
  }

  if (session.find !== undefined) {
    try {
      const result = await session.find(resolved, options);
      rememberResult(session, result);
      return result;
    } catch (error) {
      if (isPrismError(error) && error.code === 'element-not-found') return emptyResult(error);
      if (!(hostOk && isPrismError(error) && error.code === 'unsupported')) throw error;
    }
  }

  const error = nonHostLocatorError(resolved, web, 'session');
  if (error !== undefined) throw error;

  const { scope, max, ancestors, settle, timeoutMs, signal } = options;
  const treeOptions: TreeOptions = {
    ...(settle === undefined ? {} : { settle }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(signal === undefined ? {} : { signal }),
    ...(wantsWebContent(resolved) ? { webContent: 'include' as const } : {}),
  };
  const snapshot = await session.tree(treeOptions);
  const freshScope = scope === undefined ? undefined : reresolveScope(session, scope, snapshot);
  rememberSnapshot(session, snapshot);
  return findInSnapshot(snapshot, resolved, {
    ...(freshScope === undefined ? {} : { scope: freshScope }),
    ...(max === undefined ? {} : { max }),
    ...(ancestors === undefined ? {} : { ancestors }),
  });
}
