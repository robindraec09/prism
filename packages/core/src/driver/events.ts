import type { WebViewDescriptor } from './contexts.js';
import type { AppState } from './lifecycle.js';
import type { OpenString } from './open-string.js';
import type { KnownEventSource } from './wire.js';

/**
 * Ways an app can die, as reported in `app.crashed` (protocol.md §8).
 *
 * @example
 * ```ts
 * import { KNOWN_CRASH_KINDS } from '@prismtest/core';
 *
 * KNOWN_CRASH_KINDS.includes('anr'); // true
 * ```
 */
export const KNOWN_CRASH_KINDS = ['crash', 'anr', 'killed'] as const;

/**
 * A crash kind listed in {@link KNOWN_CRASH_KINDS}.
 *
 * @example
 * ```ts
 * import type { KnownCrashKind } from '@prismtest/core';
 *
 * const kind: KnownCrashKind = 'crash';
 * ```
 */
export type KnownCrashKind = (typeof KNOWN_CRASH_KINDS)[number];

/**
 * `data` of every session event core understands, by event name
 * (protocol.md §8, phase 1 events except the `alert.*` pair, which come with
 * the alert members).
 *
 * @example
 * ```ts
 * import type { DriverEventMap } from '@prismtest/core';
 *
 * const crash: DriverEventMap['app.crashed'] = { appId: 'com.example.shop', pid: 4211, kind: 'crash' };
 * ```
 */
export interface DriverEventMap {
  /** The app under test died: a crash, an ANR (Android) or a kill by the system. */
  readonly 'app.crashed': {
    readonly appId: string;
    readonly pid?: number;
    readonly kind: OpenString<KnownCrashKind>;
    readonly message?: string;
    /** The last lines of the platform log (at most 200), joined with `\n`, secrets masked. */
    readonly log?: string;
  };
  /** The app moved between states (for example `foreground` → `background`). */
  readonly 'app.stateChanged': { readonly appId: string; readonly state: AppState };
  /** A WebView appeared; it may become a web context (HYB-1). */
  readonly 'webview.created': WebViewDescriptor;
  /** A WebView went away; contexts attached to it now give `context-not-found`. */
  readonly 'webview.destroyed': WebViewDescriptor;
  /** Something the report should show (principle 5), for example `implicit-wait` or `event-gap`. */
  readonly 'agent.warning': { readonly message: string; readonly code?: string };
}

/**
 * Names of the events in {@link DriverEventMap}, as a runtime list.
 *
 * @example
 * ```ts
 * import { KNOWN_DRIVER_EVENTS } from '@prismtest/core';
 *
 * KNOWN_DRIVER_EVENTS.includes('webview.created'); // true
 * ```
 */
export const KNOWN_DRIVER_EVENTS = [
  'app.crashed',
  'app.stateChanged',
  'webview.created',
  'webview.destroyed',
  'agent.warning',
] as const satisfies readonly (keyof DriverEventMap)[];

/**
 * The name of an event core understands.
 *
 * @example
 * ```ts
 * import type { DriverEventName } from '@prismtest/core';
 *
 * const name: DriverEventName = 'app.crashed';
 * ```
 */
export type DriverEventName = keyof DriverEventMap;

/**
 * One session event, delivered to {@link DriverSession.onEvent} listeners.
 * A union over {@link DriverEventMap}, so checking `name` narrows `data`.
 *
 * Closed on purpose: protocol.md §5.2 rule 3 says receivers ignore unknown
 * events, so drivers drop names that are not in the map. An event added by a
 * newer protocol minor version reaches core once core adds it here.
 *
 * @example
 * ```ts
 * import type { DriverEvent } from '@prismtest/core';
 *
 * function describe(event: DriverEvent): string {
 *   if (event.name === 'app.crashed') return `${event.data.appId} died (${event.data.kind})`;
 *   return event.name;
 * }
 * ```
 */
export type DriverEvent = {
  readonly [K in DriverEventName]: {
    readonly name: K;
    /** ISO 8601 time the event happened (the wire `time`). */
    readonly time: string;
    /** `agent`, or `host` when the host driver synthesised it (for example from logcat). */
    readonly source: OpenString<KnownEventSource>;
    readonly data: DriverEventMap[K];
  };
}[DriverEventName];

/**
 * A listener for {@link DriverSession.onEvent}. Called synchronously; it
 * must not throw (drivers ignore what it throws) and should return quickly.
 *
 * @example
 * ```ts
 * import type { DriverEventListener } from '@prismtest/core';
 *
 * const seen: string[] = [];
 * const listener: DriverEventListener = (event) => {
 *   seen.push(event.name);
 * };
 * ```
 */
export type DriverEventListener = (event: DriverEvent) => void;
