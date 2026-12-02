import { PrismError } from '../driver/errors.js';

/**
 * Default auto-wait timeout for actions (`act`), in milliseconds: 10 s.
 * Mobile screens on CI emulators often need several seconds after a
 * navigation or a transition, and 10 s is the protocol's per-command
 * default too (protocol.md §9.5).
 *
 * @example
 * ```ts
 * import { DEFAULT_ACTION_TIMEOUT_MS } from '@prismtest/core';
 *
 * DEFAULT_ACTION_TIMEOUT_MS; // 10000
 * ```
 */
export const DEFAULT_ACTION_TIMEOUT_MS = 10_000;

/**
 * Default timeout for retrying assertions (`expect`), in milliseconds: 5 s.
 * Assertions usually check a screen that is already there, so they fail
 * faster than actions.
 *
 * @example
 * ```ts
 * import { DEFAULT_EXPECT_TIMEOUT_MS } from '@prismtest/core';
 *
 * DEFAULT_EXPECT_TIMEOUT_MS; // 5000
 * ```
 */
export const DEFAULT_EXPECT_TIMEOUT_MS = 5_000;

/**
 * Process-wide auto-wait defaults. A per-call `timeoutMs` overrides them.
 *
 * @example
 * ```ts
 * import type { AutoWaitDefaults } from '@prismtest/core';
 *
 * const ci: AutoWaitDefaults = { actionTimeoutMs: 20_000, expectTimeoutMs: 10_000 };
 * ```
 */
export interface AutoWaitDefaults {
  /** How long `act` waits for an element to become actionable. */
  readonly actionTimeoutMs: number;
  /** How long `expect` matchers poll before failing. */
  readonly expectTimeoutMs: number;
}

const KEYS: readonly string[] = ['actionTimeoutMs', 'expectTimeoutMs'];

let defaults: AutoWaitDefaults = {
  actionTimeoutMs: DEFAULT_ACTION_TIMEOUT_MS,
  expectTimeoutMs: DEFAULT_EXPECT_TIMEOUT_MS,
};

/**
 * Returns the current process-wide auto-wait defaults.
 *
 * @returns The defaults `act` and `expect` use when a call gives no `timeoutMs`.
 *
 * @example
 * ```ts
 * import { getAutoWaitDefaults } from '@prismtest/core';
 *
 * getAutoWaitDefaults().actionTimeoutMs; // 10000 unless changed
 * ```
 */
export function getAutoWaitDefaults(): AutoWaitDefaults {
  return defaults;
}

/**
 * Changes the process-wide auto-wait defaults (CORE-5 "configurable
 * timeouts"). The runner (P0-07) will call this from the config file and per
 * test; a per-call `timeoutMs` still wins.
 *
 * The defaults are **process-global**: they apply to every session and every
 * test running in this process (and module copy), including tests running
 * concurrently in it. Restore the returned value when a change should only
 * apply to one test.
 *
 * @param changes - The defaults to change; omitted fields keep their value.
 * @returns The previous defaults, so a caller can restore them.
 * @throws PrismError `invalid-request` for a negative or non-finite timeout,
 *   or an unknown key (a typo such as `actionTimeout` would otherwise be ignored).
 *
 * @example
 * ```ts
 * import { setAutoWaitDefaults } from '@prismtest/core';
 *
 * const previous = setAutoWaitDefaults({ actionTimeoutMs: 20_000 });
 * // ... slow CI device ...
 * setAutoWaitDefaults(previous);
 * ```
 */
export function setAutoWaitDefaults(changes: Partial<AutoWaitDefaults>): AutoWaitDefaults {
  for (const [key, value] of Object.entries(changes)) {
    if (!KEYS.includes(key)) {
      throw new PrismError({
        code: 'invalid-request',
        message: `setAutoWaitDefaults() has no option "${key}". Known options: ${KEYS.join(', ')}.`,
        details: { param: key },
      });
    }
    if (value !== undefined) checkTimeout(value, key);
  }
  const previous = defaults;
  defaults = {
    actionTimeoutMs: changes.actionTimeoutMs ?? previous.actionTimeoutMs,
    expectTimeoutMs: changes.expectTimeoutMs ?? previous.expectTimeoutMs,
  };
  return previous;
}

/** Throws `invalid-request` unless `value` is a finite number of milliseconds >= 0. */
export function checkTimeout(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new PrismError({
      code: 'invalid-request',
      message: `${name} must be a finite number of milliseconds >= 0, but got ${String(value)}. Pass for example 5000 for 5 s.`,
      details: { param: name, value: String(value) },
    });
  }
  return value;
}
