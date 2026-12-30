import type { Rect } from './geometry.js';

/**
 * A WebView found in the app's native tree (protocol `context.list` item and
 * the `data` of the `webview.created` / `webview.destroyed` events, §7.1, §8).
 *
 * @example
 * ```ts
 * import type { WebViewDescriptor } from '@prismtest/core';
 *
 * const wv: WebViewDescriptor = {
 *   nodeId: 'n14', snapshotId: 'k7q2xm4p.s-31', appId: 'com.example.shop', pid: 4211,
 *   bounds: { x: 0, y: 80, width: 360, height: 640 },
 * };
 * ```
 */
export interface WebViewDescriptor {
  /** The `webview` node in the native snapshot `snapshotId`. */
  readonly nodeId: string;
  readonly snapshotId: string;
  /** Bounds of the `webview` node, in DIP. */
  readonly bounds: Rect;
  /** Process that renders the WebView, when the platform reports it. */
  readonly pid?: number;
  /** App the WebView belongs to. */
  readonly appId: string;
  /**
   * Protocol 1.1 (§2.8): the `webview` node's `onScreen`. The host uses it
   * to pair WebViews that have the same bounds (pages of a pager) with their
   * pages. Absent from 1.0 agents.
   */
  readonly onScreen?: boolean;
}

/**
 * The native context of an app session (protocol.md §2.8).
 *
 * @example
 * ```ts
 * import type { NativeContextInfo } from '@prismtest/core';
 *
 * const native: NativeContextInfo = { id: 'native', kind: 'native' };
 * ```
 */
export interface NativeContextInfo {
  readonly id: 'native';
  readonly kind: 'native';
}

/**
 * A web context: a browser tab, a WebView page or a frame inside one
 * (protocol.md §2.8).
 *
 * @example
 * ```ts
 * import type { WebContextInfo } from '@prismtest/core';
 *
 * const checkout: WebContextInfo = {
 *   id: 'web:9A3F', kind: 'web', url: 'https://shop.example.com/checkout', title: 'Checkout',
 *   webview: { nodeId: 'n14', snapshotId: 'k7q2xm4p.s-31', appId: 'com.example.shop',
 *     bounds: { x: 0, y: 80, width: 360, height: 640 } },
 * };
 * ```
 */
export interface WebContextInfo {
  readonly id: `web:${string}`;
  readonly kind: 'web';
  /** Page URL. Pass it through `maskUrl` before it reaches a report or error. */
  readonly url?: string;
  /** Page title. */
  readonly title?: string;
  /** Frames only: the context of the page or frame that holds it. */
  readonly parent?: `web:${string}`;
  /** Hybrid apps only: the WebView that shows this page. */
  readonly webview?: WebViewDescriptor;
}

/**
 * One context of a session, as listed by {@link DriverSession.listContexts}.
 * Narrow on `kind`.
 *
 * @example
 * ```ts
 * import type { ContextInfo } from '@prismtest/core';
 *
 * const label = (c: ContextInfo) => (c.kind === 'web' ? `${c.id} ${c.title ?? ''}` : 'native');
 * ```
 */
export type ContextInfo = NativeContextInfo | WebContextInfo;

/**
 * A WebView the driver found but cannot attach to, with the reason (for
 * example WebView debugging is off in the app, HYB-1).
 *
 * @example
 * ```ts
 * import type { UninspectableWebView } from '@prismtest/core';
 *
 * const off: UninspectableWebView = {
 *   webview: { nodeId: 'n14', snapshotId: 'k7q2xm4p.s-31', appId: 'com.example.shop',
 *     bounds: { x: 0, y: 80, width: 360, height: 640 } },
 *   reason: 'No DevTools socket for pid 4211: call WebView.setWebContentsDebuggingEnabled(true) in debug builds.',
 * };
 * ```
 */
export interface UninspectableWebView {
  readonly webview: WebViewDescriptor;
  /** What is wrong and how to fix it, ready for an error message. */
  readonly reason: string;
}

/**
 * Result of {@link DriverSession.listContexts}.
 *
 * @example
 * ```ts
 * import type { ContextList } from '@prismtest/core';
 *
 * const list: ContextList = { contexts: [{ id: 'native', kind: 'native' }], uninspectable: [] };
 * ```
 */
export interface ContextList {
  /** Contexts that {@link DriverSession.attachContext} accepts, `native` first when present. */
  readonly contexts: readonly ContextInfo[];
  /** WebViews that have no web context, so only their `webContent` nodes are reachable. */
  readonly uninspectable: readonly UninspectableWebView[];
}
