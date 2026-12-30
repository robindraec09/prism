import type { DriverSession } from './driver.js';
import { PrismError } from './errors.js';

/**
 * The name of an optional {@link DriverSession} member: a feature a driver
 * may leave out.
 *
 * @example
 * ```ts
 * import type { OptionalSessionMember } from '@prismtest/core';
 *
 * const member: OptionalSessionMember = 'installApp';
 * ```
 */
export type OptionalSessionMember = {
  [K in keyof DriverSession]-?: Record<never, never> extends Pick<DriverSession, K> ? K : never;
}[keyof DriverSession];

const APP_LIFECYCLE =
  'App lifecycle needs an Android or iOS driver; a browser session has no apps to install or launch.';
const RECORDING =
  'Use a driver that records video (Android, iOS simulator); web sessions keep screencast frames in the trace instead.';
const KEYBOARD = 'Only native drivers have a software keyboard to inspect or hide.';
const CONTEXTS =
  'Contexts exist in hybrid app sessions and in browser sessions with several pages or frames.';
const COOKIES = 'Cookies are available in web sessions only for now.';
const OTHER_ACTION = 'Use another action, or a driver that supports it.';

/**
 * The next step for each optional member, used in `unsupported` messages.
 * A `Record` over every optional member, so adding a member without a hint
 * fails to compile.
 */
const NEXT_STEP: Readonly<Record<OptionalSessionMember, string>> = {
  find: 'Locators are matched on a tree() snapshot instead; css and xpath need a web context.',
  type: 'Use a driver that can type text, or setValue for sliders and pickers.',
  navigate: 'Navigation works in web sessions; open screens of an app with taps or launchApp.',
  doubleTap: OTHER_ACTION,
  hover: 'Hover exists in web sessions only; on touch screens, tap or long-press instead.',
  longPress: OTHER_ACTION,
  clear: OTHER_ACTION,
  setValue: OTHER_ACTION,
  swipe: OTHER_ACTION,
  scroll: OTHER_ACTION,
  scrollIntoView: OTHER_ACTION,
  drag: OTHER_ACTION,
  pinch: OTHER_ACTION,
  pressKey: OTHER_ACTION,
  back: "iOS has no system back button: tap the navigation bar's back button instead.",
  home: 'Only native drivers have a home screen.',
  hitTest: OTHER_ACTION,
  waitForIdle: 'Wait for a visible state with expect() instead.',
  getCookies: COOKIES,
  setCookies: COOKIES,
  clearCookies: COOKIES,
  installApp: APP_LIFECYCLE,
  uninstallApp: APP_LIFECYCLE,
  clearAppData: APP_LIFECYCLE,
  resetApp: APP_LIFECYCLE,
  launchApp: APP_LIFECYCLE,
  terminateApp: APP_LIFECYCLE,
  appState: APP_LIFECYCLE,
  startRecording: RECORDING,
  stopRecording: RECORDING,
  abortRecording: RECORDING,
  keyboardState: KEYBOARD,
  hideKeyboard: KEYBOARD,
  select: 'Tap the field, then tap the option.',
  listContexts: CONTEXTS,
  attachContext: CONTEXTS,
  onEvent: 'This driver reports no events; a crash still fails the next command with app-crashed.',
};

/**
 * Every optional {@link DriverSession} member, phase 0 and phase 1, in
 * declaration order. Useful for wrappers that forward a session's members
 * (for example a trace recorder), which must copy only the members the
 * driver has.
 *
 * @example
 * ```ts
 * import { OPTIONAL_SESSION_MEMBERS, type DriverSession } from '@prismtest/core';
 *
 * const offered = (s: DriverSession) => OPTIONAL_SESSION_MEMBERS.filter((m) => s[m] !== undefined);
 * ```
 */
export const OPTIONAL_SESSION_MEMBERS: readonly OptionalSessionMember[] = Object.freeze(
  Object.keys(NEXT_STEP) as OptionalSessionMember[],
);

/**
 * Builds the `unsupported` error core raises when a session lacks an
 * optional member: it names the feature, the member and the platform, and
 * says what to do instead. `details` is `{ feature, member, platform }`,
 * where `feature` is the caller's `feature` string when given (for example
 * `app.install()`), else the member name (as in other `unsupported` errors).
 *
 * @param feature - What the user called, for the start of the message
 *   (for example `app.install()`). Default: `DriverSession.<member>`.
 *
 * @example
 * ```ts
 * import { unsupportedMember, type DriverSession } from '@prismtest/core';
 *
 * declare const session: DriverSession;
 * if (session.hideKeyboard === undefined) throw unsupportedMember(session, 'hideKeyboard');
 * ```
 */
export function unsupportedMember(
  session: DriverSession,
  member: OptionalSessionMember,
  feature?: string,
): PrismError {
  const platform = session.info.platform;
  return new PrismError({
    code: 'unsupported',
    message:
      `${feature ?? `DriverSession.${member}`} needs the driver member ${member}, ` +
      `which the ${platform} driver of this session does not implement. ${NEXT_STEP[member]}`,
    retryable: false,
    details: { feature: feature ?? member, member, platform },
  });
}

/**
 * Returns an optional session member bound to its session, or throws the
 * `unsupported` error of {@link unsupportedMember} when the driver does not
 * implement it. Core uses this for every optional member that has no
 * fallback, so the message always names what is missing.
 *
 * @param feature - What the user called, for the message; see {@link unsupportedMember}.
 * @throws PrismError `unsupported` naming the member and the platform.
 *
 * @example
 * ```ts
 * import { requireSessionMember, type DriverSession } from '@prismtest/core';
 *
 * async function install(session: DriverSession, apk: string): Promise<string> {
 *   const installApp = requireSessionMember(session, 'installApp', 'app.install()');
 *   return (await installApp(apk)).id;
 * }
 * ```
 */
export function requireSessionMember<K extends OptionalSessionMember>(
  session: DriverSession,
  member: K,
  feature?: string,
): NonNullable<DriverSession[K]> {
  const fn: unknown = session[member];
  if (typeof fn !== 'function') throw unsupportedMember(session, member, feature);
  return (fn as (...args: never[]) => unknown).bind(session) as NonNullable<DriverSession[K]>;
}
