import type { CallOptions } from './actions.js';
import type { Rect } from './geometry.js';
import type { ContextId } from './tree.js';

/**
 * A WebView in a native app, as the agent sees it (protocol `context.list`
 * items and the data of `webview.created` / `webview.destroyed` events).
 * The host joins descriptors with web targets (CDP or WebKit) into
 * {@link ContextInfo}s.
 *
 * @example
 * ```ts
 * import type { WebViewDescriptor } from '@prismtest/core';
 *
 * const w: WebViewDescriptor = {
 *   nodeId: 'n14', snapshotId: 'k7q2xm4p.s-9', bounds: { x: 0, y: 96, width: 360, height: 640 },
 *   pid: 4211, appId: 'com.example.shop',
 * };
 * ```
 */
export interface WebViewDescriptor {
  /** The `webview` node, valid with `snapshotId` (protocol.md §7.2). */
  readonly nodeId: string;
  readonly snapshotId: string;
  /** The WebView's bounds in DIP. */
  readonly bounds: Rect;
  /** Process that hosts the WebView; the host uses it to find the DevTools socket. */
  readonly pid?: number;
  readonly appId: string;
}

/**
 * A context a session can search and act in (protocol.md §2.8): the native
 * UI, or one web page (a browser tab or a WebView of a hybrid app).
 *
 * @example
 * ```ts
 * import type { ContextInfo } from '@prismtest/core';
 *
 * const native: ContextInfo = { id: 'native', kind: 'native', attachable: true };
 * const checkout: ContextInfo = {
 *   id: 'web:6F1A0C', kind: 'web', attachable: true, url: 'https://shop.example/checkout', title: 'Checkout',
 *   webview: { nodeId: 'n14', snapshotId: 'k7q2xm4p.s-9', bounds: { x: 0, y: 96, width: 360, height: 640 }, pid: 4211, appId: 'com.example.shop' },
 * };
 * ```
 */
export interface ContextInfo {
  readonly id: ContextId;
  readonly kind: 'native' | 'web';
  /**
   * Whether `DriverSession.attachContext` can attach to it. A WebView
   * without debugging enabled is listed with `attachable: false` and a
   * `notAttachableReason` that says how to fix it.
   */
  readonly attachable: boolean;
  /** One sentence: why it cannot be attached, and the fix. Only when `attachable` is `false`. */
  readonly notAttachableReason?: string;
  /** Web contexts: the page URL, masked with `maskUrl` when it is shown. */
  readonly url?: string;
  readonly title?: string;
  /** Hybrid web contexts: the WebView that shows the page. */
  readonly webview?: WebViewDescriptor;
}

/**
 * Options for `DriverSession.listContexts`.
 *
 * @example
 * ```ts
 * import type { ListContextsOptions } from '@prismtest/core';
 *
 * const opts: ListContextsOptions = { timeoutMs: 2_000 };
 * ```
 */
export type ListContextsOptions = CallOptions;
