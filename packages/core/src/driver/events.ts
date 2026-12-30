import type { AppState } from './app-lifecycle.js';
import type { WebViewDescriptor } from './contexts.js';
import type { OpenString } from './open-string.js';
import type { KnownEventSource } from './wire.js';

/**
 * Fields every driver event has.
 *
 * @example
 * ```ts
 * import type { DriverEventBase } from '@prismtest/core';
 *
 * const when = (e: DriverEventBase) => new Date(e.time).getTime();
 * ```
 */
export interface DriverEventBase {
  /** ISO 8601. */
  readonly time: string;
  /** `agent`, or `host` when the host driver made the event (for example from logcat). */
  readonly source: OpenString<KnownEventSource>;
}

/**
 * The app under test died: crash, ANR or killed (protocol event
 * `app.crashed`). `log` lines are masked by the agent and again by the host.
 *
 * @example
 * ```ts
 * import type { AppCrashedEvent } from '@prismtest/core';
 *
 * const e: AppCrashedEvent = {
 *   name: 'app.crashed', time: '2026-12-30T10:00:00.000Z', source: 'agent',
 *   data: { appId: 'com.example.shop', pid: 4211, kind: 'crash', message: 'java.lang.IllegalStateException' },
 * };
 * ```
 */
export interface AppCrashedEvent extends DriverEventBase {
  readonly name: 'app.crashed';
  readonly data: {
    readonly appId: string;
    readonly pid?: number;
    readonly kind: OpenString<'crash' | 'anr' | 'killed'>;
    readonly message?: string;
    /** Last lines of the device log (at most 200), secrets masked. */
    readonly log?: string;
  };
}

/**
 * The app under test changed state (protocol event `app.stateChanged`).
 *
 * @example
 * ```ts
 * import type { AppStateChangedEvent } from '@prismtest/core';
 *
 * const e: AppStateChangedEvent = {
 *   name: 'app.stateChanged', time: '2026-12-30T10:00:00.000Z', source: 'agent',
 *   data: { appId: 'com.example.shop', state: 'background' },
 * };
 * ```
 */
export interface AppStateChangedEvent extends DriverEventBase {
  readonly name: 'app.stateChanged';
  readonly data: { readonly appId: string; readonly state: AppState };
}

/**
 * A WebView appeared or went away (protocol events `webview.created` and
 * `webview.destroyed`). A hint for hybrid context switching; core still
 * calls `DriverSession.listContexts` before relying on it.
 *
 * @example
 * ```ts
 * import type { WebViewEvent } from '@prismtest/core';
 *
 * const e: WebViewEvent = {
 *   name: 'webview.created', time: '2026-12-30T10:00:00.000Z', source: 'agent',
 *   data: { nodeId: 'n14', snapshotId: 'k7q2xm4p.s-9', bounds: { x: 0, y: 96, width: 360, height: 640 }, appId: 'com.example.shop' },
 * };
 * ```
 */
export interface WebViewEvent extends DriverEventBase {
  readonly name: 'webview.created' | 'webview.destroyed';
  readonly data: WebViewDescriptor;
}

/**
 * Something the report should show (principle 5), for example a forced
 * platform wait or a slow traversal (protocol event `agent.warning`).
 *
 * @example
 * ```ts
 * import type { AgentWarningEvent } from '@prismtest/core';
 *
 * const e: AgentWarningEvent = {
 *   name: 'agent.warning', time: '2026-12-30T10:00:00.000Z', source: 'agent',
 *   data: { message: 'The tree took 1.4 s to capture (2,300 nodes).', code: 'slow-traversal' },
 * };
 * ```
 */
export interface AgentWarningEvent extends DriverEventBase {
  readonly name: 'agent.warning';
  readonly data: { readonly message: string; readonly code?: string };
}

/**
 * An event from a driver session. A closed union so listeners can switch on
 * `name`: drivers drop events whose name this version does not define
 * (protocol.md §5.2 rule 3, "unknown event → ignore").
 *
 * @example
 * ```ts
 * import type { DriverEvent } from '@prismtest/core';
 *
 * function describe(e: DriverEvent): string {
 *   switch (e.name) {
 *     case 'app.crashed': return `${e.data.appId} ${e.data.kind}`;
 *     case 'app.stateChanged': return `${e.data.appId} is ${e.data.state}`;
 *     case 'webview.created':
 *     case 'webview.destroyed': return `${e.name} in ${e.data.appId}`;
 *     case 'agent.warning': return e.data.message;
 *   }
 * }
 * ```
 */
export type DriverEvent = AppCrashedEvent | AppStateChangedEvent | WebViewEvent | AgentWarningEvent;

/**
 * Event names a driver may emit.
 *
 * @example
 * ```ts
 * import { DRIVER_EVENT_NAMES } from '@prismtest/core';
 *
 * DRIVER_EVENT_NAMES.includes('app.crashed'); // true
 * ```
 */
export const DRIVER_EVENT_NAMES = [
  'app.crashed',
  'app.stateChanged',
  'webview.created',
  'webview.destroyed',
  'agent.warning',
] as const satisfies readonly DriverEvent['name'][];

/**
 * A listener for `DriverSession.onEvent`. Called synchronously in event
 * order; it must not throw (a thrown error is caught and dropped by the
 * driver) and should return quickly.
 *
 * @example
 * ```ts
 * import type { DriverEventListener } from '@prismtest/core';
 *
 * const crashes: string[] = [];
 * const listener: DriverEventListener = (e) => {
 *   if (e.name === 'app.crashed') crashes.push(e.data.appId);
 * };
 * ```
 */
export type DriverEventListener = (event: DriverEvent) => void;
