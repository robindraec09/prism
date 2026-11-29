import type { DriverSession, FindOptions, TreeOptions } from '../driver/driver.js';
import { isPrismError } from '../driver/errors.js';
import type { Locator, ResolvedLocator } from '../driver/locator.js';
import type { FindResult } from '../driver/tree.js';
import { findInSnapshot, isHostResolvable, nonHostLocatorError } from './match.js';
import { platformBranchFor, resolvePlatform } from './platform.js';

function some(locator: ResolvedLocator, test: (l: ResolvedLocator) => boolean): boolean {
  if (test(locator)) return true;
  switch (locator.kind) {
    case 'and':
    case 'or':
      return locator.of.some((l) => some(l, test));
    case 'within':
      return some(locator.scope, test) || some(locator.target, test);
    default:
      return false;
  }
}

/**
 * Finds the nodes a locator matches in a live session, once (no waiting or
 * retrying; that is auto-wait's job). Phase 0 searches one context per
 * session: the page for web sessions, `native` for app sessions.
 *
 * 1. Picks the `platform` branch: `web` for web sessions, else the device
 *    platform (CORE-3).
 * 2. If the driver implements `find`, asks it. This is how `by.css` works:
 *    the web driver evaluates the selector in the browser.
 * 3. If the driver has no `find`, or answers `unsupported`, and the locator
 *    is host-resolvable (`role`, `text`, `label`, `testId`, `and`, `or`,
 *    `within`), captures `session.tree()` and matches with
 *    {@link findInSnapshot} (protocol.md §3.2 fallback). Native `webContent`
 *    nodes are requested only when the locator sets `includeWebContent`.
 *
 * @param session - A driver session.
 * @param locator - Any locator, as built by `by.*`.
 * @param options - Same as the driver's `find` options; `settle`,
 *   `timeoutMs` and `signal` also apply to the fallback `tree()` call.
 * @returns The matches, in document order.
 * @throws PrismError `unsupported` when the locator cannot be resolved in
 *   this session (for example `by.css` in a native app, or `by.css` with a
 *   driver that has no `find`), or any error the driver raises.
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
): Promise<FindResult> {
  const web = session.info.platform === 'web';
  const resolved = resolvePlatform(
    locator,
    web ? 'web' : platformBranchFor('native', session.info.platform),
  );
  const hostOk = isHostResolvable(resolved);

  if (!web && some(resolved, (l) => l.kind === 'css')) {
    // No driver can evaluate CSS in a native context: fail before any call.
    throw nonHostLocatorError(resolved, false, 'session');
  }

  if (session.find !== undefined) {
    try {
      return await session.find(resolved, options);
    } catch (error) {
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
    ...(some(resolved, (l) => l.includeWebContent === true)
      ? { webContent: 'include' as const }
      : {}),
  };
  const snapshot = await session.tree(treeOptions);
  return findInSnapshot(snapshot, resolved, {
    ...(scope === undefined ? {} : { scope }),
    ...(max === undefined ? {} : { max }),
    ...(ancestors === undefined ? {} : { ancestors }),
  });
}
