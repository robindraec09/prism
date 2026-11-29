import { PrismError } from '../driver/errors.js';
import type { Locator, LocatorOptions, ResolvedLocator } from '../driver/locator.js';
import { isWebContext, type ContextId, type Platform } from '../driver/tree.js';

/**
 * The branch of a `platform` locator that applies to a search: `web` for
 * `web:*` contexts, `android` or `ios` for the native context of that device.
 *
 * @example
 * ```ts
 * import type { PlatformBranch } from '@prismtest/core';
 *
 * const branch: PlatformBranch = 'ios';
 * ```
 */
export type PlatformBranch = 'web' | 'android' | 'ios';

/**
 * Picks the `platform` locator branch for a context (protocol.md §3.2,
 * "Override selection"): `web` for any `web:*` context; in the `native`
 * context, `android` or `ios` by device platform.
 *
 * @param context - The context being searched.
 * @param platform - The device platform of the session or snapshot.
 * @returns The branch key, or `null` when only `default` can apply (a native
 *   context on a platform this version does not know).
 *
 * @example
 * ```ts
 * import { platformBranchFor } from '@prismtest/core';
 *
 * platformBranchFor('native', 'android'); // 'android'
 * platformBranchFor('web:9A3F/frame-2', 'android'); // 'web': a WebView in an Android app
 * ```
 */
export function platformBranchFor(context: ContextId, platform: Platform): PlatformBranch | null {
  if (isWebContext(context)) return 'web';
  if (platform === 'android') return 'android';
  if (platform === 'ios') return 'ios';
  return null;
}

function hasOptions(options: LocatorOptions): boolean {
  return (
    options.nth !== undefined ||
    options.filter !== undefined ||
    options.includeWebContent !== undefined
  );
}

/**
 * Replaces every `platform` node in a locator, at any depth, by the branch
 * for `branch`, else by its `default` branch (CORE-3, protocol.md §3.2). The
 * result contains no `platform` node, so it can go to a driver.
 *
 * A `platform` node's own `nth`, `filter` or `includeWebContent` still apply:
 * the chosen branch is wrapped in a one-operand `and` that carries them,
 * which selects exactly the same nodes.
 *
 * @param locator - Any locator.
 * @param branch - The branch for the context being searched (see
 *   {@link platformBranchFor}); `null` uses `default` only.
 * @returns The locator with every override resolved.
 * @throws PrismError `unsupported` naming the missing key when a `platform`
 *   node has neither that branch nor `default`.
 *
 * @example
 * ```ts
 * import { by, resolvePlatform } from '@prismtest/core';
 *
 * const signIn = by.platform({
 *   android: by.testId('sign_in'),
 *   ios: by.testId('signInButton'),
 *   default: by.role('button', { name: 'Sign in' }),
 * });
 * resolvePlatform(signIn, 'ios'); // { kind: 'testId', value: 'signInButton' }
 * resolvePlatform(signIn, 'web'); // { kind: 'role', role: 'button', name: { text: 'Sign in' } }
 * ```
 */
export function resolvePlatform(locator: Locator, branch: PlatformBranch | null): ResolvedLocator {
  switch (locator.kind) {
    case 'platform': {
      const { kind: _kind, web, android, ios, default: fallback, ...options } = locator;
      const own =
        branch === 'web'
          ? web
          : branch === 'android'
            ? android
            : branch === 'ios'
              ? ios
              : undefined;
      const chosen = own ?? fallback;
      if (chosen === undefined) {
        const present = (['web', 'android', 'ios', 'default'] as const).filter(
          (key) => locator[key] !== undefined,
        );
        const key = branch ?? 'default';
        throw new PrismError({
          code: 'unsupported',
          message:
            branch === null
              ? `The platform locator has no "default" branch (it has: ${present.join(', ')}), and this ` +
                `native platform has no branch of its own. Add the "default" branch.`
              : `The platform locator has no "${branch}" branch and no "default" branch ` +
                `(it has: ${present.join(', ')}), so it cannot be used in a ${branch} context. ` +
                `Add the "${branch}" or "default" branch.`,
          details: { missing: key, present, locator },
        });
      }
      const resolved = resolvePlatform(chosen, branch);
      return hasOptions(options) ? { kind: 'and', of: [resolved], ...options } : resolved;
    }
    case 'and':
    case 'or': {
      const [first, ...rest] = locator.of;
      return {
        ...locator,
        of: [resolvePlatform(first, branch), ...rest.map((l) => resolvePlatform(l, branch))],
      };
    }
    case 'within':
      return {
        ...locator,
        scope: resolvePlatform(locator.scope, branch),
        target: resolvePlatform(locator.target, branch),
      };
    default:
      return locator;
  }
}
