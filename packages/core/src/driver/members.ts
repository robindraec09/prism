import type { DriverSession } from './driver.js';
import { PrismError } from './errors.js';

/**
 * The optional `DriverSession` members added in phase 1
 * (driver-interface.md §5), in the order the note lists them.
 *
 * @example
 * ```ts
 * import { PHASE1_SESSION_MEMBERS } from '@prismtest/core';
 *
 * const missing = (s: object) => PHASE1_SESSION_MEMBERS.filter((m) => !(m in s));
 * ```
 */
export const PHASE1_SESSION_MEMBERS = [
  'installApp',
  'uninstallApp',
  'clearAppData',
  'resetApp',
  'launchApp',
  'terminateApp',
  'appState',
  'startRecording',
  'keyboardState',
  'hideKeyboard',
  'select',
  'listContexts',
  'attachContext',
  'onEvent',
] as const satisfies readonly OptionalSessionMember[];

/**
 * Names of the `DriverSession` members a driver may leave out.
 *
 * @example
 * ```ts
 * import type { OptionalSessionMember } from '@prismtest/core';
 *
 * const m: OptionalSessionMember = 'launchApp';
 * ```
 */
export type OptionalSessionMember = {
  [K in keyof DriverSession]-?: undefined extends DriverSession[K] ? K : never;
}[keyof DriverSession];

/**
 * Returns a driver's optional member bound to its session, or throws the
 * `unsupported` error core gives when the driver does not implement it. The
 * error names the member, the feature the caller wanted and the platform, so
 * every missing member fails the same way.
 *
 * @param session - The driver session.
 * @param member - The optional member to use.
 * @param feature - What the caller was doing, for the message (for example
 *   `app.launch()`); defaults to the member name.
 * @throws PrismError `unsupported`, `retryable: false`, with
 *   `details: { feature, member, platform }`.
 *
 * @example
 * ```ts
 * import { requireSessionMember, type DriverSession } from '@prismtest/core';
 *
 * async function relaunch(session: DriverSession, appId: string) {
 *   const launchApp = requireSessionMember(session, 'launchApp', 'app.relaunch()');
 *   return launchApp(appId, { coldStart: true });
 * }
 * ```
 */
export function requireSessionMember<K extends OptionalSessionMember>(
  session: DriverSession,
  member: K,
  feature: string = member,
): NonNullable<DriverSession[K]> {
  const fn: unknown = session[member];
  if (typeof fn !== 'function') {
    const platform = session.info.platform;
    throw new PrismError({
      code: 'unsupported',
      message:
        `${feature} needs DriverSession.${member}, but this ${platform} driver does not implement it. ` +
        `Use a driver that supports ${member} (driver-interface.md §5 lists which do), or leave this step out on ${platform}.`,
      retryable: false,
      details: { feature, member, platform },
    });
  }
  return (fn as (...args: unknown[]) => unknown).bind(session) as NonNullable<DriverSession[K]>;
}
