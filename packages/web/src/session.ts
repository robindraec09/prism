import {
  PrismError,
  isLocatorTarget,
  isNodeTarget,
  type ActedOn,
  type ActionMatch,
  type ActionOptions,
  type ActionResult,
  type CallOptions,
  type Capability,
  type Checks,
  type ContextId,
  type DriverSession,
  type FindOptions,
  type FindResult,
  type Idle,
  type Key,
  type NodeRef,
  type NotInteractableReason,
  type Point,
  type ResolvedLocator,
  type Screenshot,
  type ScreenshotOptions,
  type SessionInfo,
  type Settle,
  type Target,
  type TreeOptions,
  type TypeOptions,
  type TypeResult,
  type UiSnapshot,
  type WaitForIdleOptions,
} from '@prismtest/core';

import { CallGate } from './call-gate.js';
import { CdpError, type CdpConnection } from './cdp/connection.js';
import {
  BROWSER_QUERY_SOURCE,
  buildMatch,
  locatorStrategy,
  matchTestId,
  toFindResult,
  unsupportedLocator,
} from './find.js';
import { imageSize } from './image.js';
import {
  IDLE_SOURCE,
  INSPECT_SOURCE,
  PREPARE_TYPING_SOURCE,
  VIEWPORT_SOURCE,
} from './page-scripts.js';
import { normaliseText } from './text.js';
import {
  SNAPSHOT_STYLES,
  buildSnapshot,
  fingerprintOf,
  implicitRole,
  isNameFromContent,
  mapAxRole,
  type BuiltSnapshot,
  type CdpAxNode,
  type CdpCaptureSnapshot,
  type NodeEntry,
  type Viewport,
} from './tree.js';

/** Default per-call budgets in ms (protocol.md §9.5). */
const TIMEOUTS = { call: 10_000, navigate: 30_000 } as const;

/** Roles that receive input; retargeting stops at the nearest one (protocol.md §9.2). */
const ACTIONABLE_ROLES: ReadonlySet<string> = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'combobox',
  'tab',
  'menuitem',
  'option',
  'listitem',
  'cell',
]);

/** Roles that are retargeted to their nearest actionable ancestor (protocol.md §9.2). */
const RETARGETED_ROLES: ReadonlySet<string> = new Set(['text', 'image', 'generic', 'heading']);

/** CDP messages meaning the page's JavaScript context went away (navigation, reload, close). */
const CONTEXT_LOST_MESSAGES = [
  'Inspected target navigated or closed',
  'Execution context was destroyed',
  'Cannot find context with specified id',
];

/**
 * Tells whether a CDP failure means the page navigated (or reloaded) under a running command.
 *
 * @param err - What a CDP command rejected with.
 * @returns `true` for the "context destroyed" family of errors.
 *
 * @example
 * ```ts
 * isContextLost(new CdpError('Runtime.evaluate', -32000, 'Execution context was destroyed.')); // true
 * ```
 */
export function isContextLost(err: unknown): boolean {
  return err instanceof CdpError && CONTEXT_LOST_MESSAGES.some((text) => err.detail.includes(text));
}

/** Roles the snapshot derives from context (protocol.md §2.3); the AX tree reports the base. */
function rolesMatch(expected: string, actual: string): boolean {
  return (
    expected === actual ||
    (expected === 'listitem' && actual === 'generic') ||
    (expected === 'tab' && actual === 'button')
  );
}

/** True when `entry` is a descendant (not the node itself) of the node `ancestorId`. */
function isBelow(built: BuiltSnapshot, entry: NodeEntry, ancestorId: string): boolean {
  for (let id = entry.parentId; id !== undefined; id = built.entries.get(id)?.parentId) {
    if (id === ancestorId) return true;
  }
  return false;
}

/** `Page.navigate` error texts that mean the URL itself is wrong, not the network. */
const BAD_URL_ERRORS = [
  'net::ERR_INVALID_URL',
  'net::ERR_UNKNOWN_URL_SCHEME',
  'net::ERR_DISALLOWED_URL_SCHEME',
];

/** Capabilities of a Chromium session (protocol.md §5.4). */
export const CHROMIUM_CAPABILITIES: readonly Capability[] = [
  // Browsers have no implicit waits to switch off.
  'idle.noImplicit',
  // settle and waitForIdle use a real DOM-quiet signal.
  'idle.signal',
  // `focused` comes from the accessibility tree's focus state.
  'state.focused',
];

interface KeyDefinition {
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  readonly text?: string;
}

const NAMED_KEYS: Readonly<Record<string, KeyDefinition>> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
};

/**
 * The key events for one character typed with `method: 'keys'`.
 *
 * @param char - One code point.
 * @returns The CDP key definition.
 *
 * @example
 * ```ts
 * import { keyForChar } from './session.js'; // internal module
 *
 * keyForChar('a'); // { key: 'a', code: 'KeyA', keyCode: 65, text: 'a' }
 * ```
 */
export function keyForChar(char: string): KeyDefinition {
  if (char === '\n' || char === '\r') return NAMED_KEYS['enter'] as KeyDefinition;
  if (char === '\t') return NAMED_KEYS['tab'] as KeyDefinition;
  if (/^[a-z]$/i.test(char)) {
    const upper = char.toUpperCase();
    return { key: char, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: char };
  }
  if (/^[0-9]$/.test(char)) {
    return { key: char, code: `Digit${char}`, keyCode: char.charCodeAt(0), text: char };
  }
  if (char === ' ') return { key: ' ', code: 'Space', keyCode: 32, text: ' ' };
  return { key: char, code: '', keyCode: 0, text: char };
}

/** What {@link ChromiumSession} needs from the launcher. */
export interface ChromiumSessionInit {
  readonly cdp: CdpConnection;
  readonly sessionId: string;
  readonly targetId: string;
  readonly instanceId: string;
  readonly info: SessionInfo;
  readonly testIdAttribute: string;
  /** Snapshots kept for node targets (protocol.md §7.2). Default 4. */
  readonly snapshotRetain?: number;
  /** Ends the browser process; called once by `close()`. */
  readonly shutdown: () => Promise<void>;
  /** The browser process, when this session launched it. */
  readonly browserProcess?: { readonly pid: number | undefined; readonly userDataDir: string };
}

interface Inspection {
  readonly connected: boolean;
  readonly rect?: { x: number; y: number; width: number; height: number };
  readonly point?: Point;
  readonly visible?: boolean;
  readonly zeroSize?: boolean;
  readonly offScreen?: boolean;
  readonly disabled?: boolean;
  readonly obscured?: boolean;
  readonly obscuredBy?: string | null;
  readonly stable?: boolean;
  readonly fingerprint?: {
    nativeType: string;
    testId: string | null;
    text: string | null;
    /** Attributes the implicit role depends on, for nodes hidden from the AX tree. */
    roleAttrs?: [string, string][];
  };
}

interface ResolvedTarget {
  readonly built: BuiltSnapshot;
  readonly entry: NodeEntry;
  readonly actedOn: NodeEntry | undefined;
  readonly match: ActionMatch | undefined;
}

function describe(entry: NodeEntry): string {
  const { node } = entry;
  const label = node.name ?? node.text ?? node.testId;
  return label === null ? `${node.role} <${node.nativeType}>` : `${node.role} "${label}"`;
}

function notInteractable(
  reason: NotInteractableReason,
  message: string,
  details: Record<string, unknown> = {},
): PrismError {
  return new PrismError({
    code: 'not-interactable',
    reason,
    message,
    details: { ...details, reason },
  });
}

/**
 * A live Chromium page driven over CDP: the web implementation of `DriverSession`
 * (`@prismtest/core`). Created by {@link chromium}'s `launch`.
 *
 * Phase 0 scope: `tree`, `find` (`css`, `xpath`, `testId`), `tap`, `type`, `pressKey`,
 * `navigate`, `screenshot`, `waitForIdle` and `close`, on the main frame of one tab.
 *
 * @example
 * ```ts
 * import { chromium } from '@prismtest/web';
 *
 * const session = await chromium.launch({ headless: true });
 * await session.navigate?.('data:text/html,<button>Go</button>');
 * const found = await session.find?.({ kind: 'css', selector: 'button' });
 * const button = found?.matches[0];
 * if (found === undefined || button === undefined) throw new Error('no button');
 * const ref = { snapshotId: found.snapshotId, nodeId: button.node.id };
 * await session.tap({ node: ref }, { checks: { visible: true, enabled: true, unobscured: true } });
 * await session.close();
 * ```
 */
export class ChromiumSession implements DriverSession {
  readonly info: SessionInfo;
  readonly capabilities: ReadonlySet<Capability> = new Set(CHROMIUM_CAPABILITIES);
  /**
   * The browser process this session launched (not part of `DriverSession`): its PID and
   * temporary profile directory, both gone after `close()`.
   */
  readonly browserProcess:
    | { readonly pid: number | undefined; readonly userDataDir: string }
    | undefined;
  private readonly cdp: CdpConnection;
  private readonly sessionId: string;
  private readonly context: ContextId;
  private readonly instanceId: string;
  private readonly testIdAttribute: string;
  private readonly snapshotRetain: number;
  private readonly snapshots = new Map<string, BuiltSnapshot>();
  private readonly gate = new CallGate();
  private readonly shutdown: () => Promise<void>;
  private snapshotCounter = 0;
  private closing: Promise<void> | undefined;

  /** @param init - Connection, target and session details from the launcher. */
  constructor(init: ChromiumSessionInit) {
    this.cdp = init.cdp;
    this.sessionId = init.sessionId;
    this.context = `web:${init.targetId}`;
    this.instanceId = init.instanceId;
    this.info = init.info;
    this.testIdAttribute = init.testIdAttribute;
    this.snapshotRetain = Math.max(1, init.snapshotRetain ?? 4);
    this.shutdown = init.shutdown;
    this.browserProcess = init.browserProcess;
    const crashed = (what: string): PrismError =>
      new PrismError({
        code: 'app-crashed',
        message: `The browser ${what}. Launch a new session; the browser's log may say why.`,
      });
    init.cdp.onClose(() => this.gate.fail(crashed('closed its DevTools connection')));
    init.cdp.on('Inspector.targetCrashed', (_params, sessionId) => {
      if (sessionId === this.sessionId) this.gate.fail(crashed('page crashed'));
    });
    init.cdp.on('Target.detachedFromTarget', (params) => {
      if (params['sessionId'] === this.sessionId) this.gate.fail(crashed('tab was closed'));
    });
  }

  // -------------------------------------------------------------------------
  // DriverSession
  // -------------------------------------------------------------------------

  readonly tree = (options?: TreeOptions): Promise<UiSnapshot> =>
    this.gate.run('tree.get', options, TIMEOUTS.call, async (signal) => {
      const rootBackendNodeId =
        options?.root === undefined ? undefined : this.lookup(options.root).entry.backendNodeId;
      const built = await this.untilDocumentStable(signal, () =>
        this.capture(signal, {
          ...(options?.settle === undefined ? {} : { settle: options.settle }),
          ...(options?.maxDepth === undefined ? {} : { maxDepth: options.maxDepth }),
          ...(options?.maxNodes === undefined ? {} : { maxNodes: options.maxNodes }),
          ...(options?.filter?.visibleOnly === undefined
            ? {}
            : { visibleOnly: options.filter.visibleOnly }),
          ...(options?.include?.raw === undefined ? {} : { includeRaw: options.include.raw }),
          ...(rootBackendNodeId === undefined ? {} : { rootBackendNodeId }),
        }),
      );
      return built.snapshot;
    });

  readonly find = (locator: ResolvedLocator, options?: FindOptions): Promise<FindResult> =>
    this.gate.run('element.find', options, TIMEOUTS.call, async (signal) => {
      const { built, candidates } = await this.resolveLocator(locator, signal, {
        ...(options?.settle === undefined ? {} : { settle: options.settle }),
        ...(options?.scope === undefined ? {} : { scope: options.scope }),
      });
      return toFindResult(built, candidates, locator, options ?? {});
    });

  readonly tap = (target: Target, options?: ActionOptions): Promise<ActionResult> =>
    this.gate.run('action.tap', options, TIMEOUTS.call, async (signal) => {
      try {
        return await this.click(target, options, signal);
      } finally {
        this.releaseObjects();
      }
    });

  readonly type = (
    target: Target | undefined,
    text: string,
    options?: TypeOptions,
  ): Promise<TypeResult> =>
    this.gate.run('action.type', options, TIMEOUTS.call, async (signal) => {
      const started = performance.now();
      const mode = options?.mode ?? 'append';
      let tapped: ActionResult | undefined;
      let objectId: string | undefined;
      try {
        if (target !== undefined) {
          // Focus by clicking, with the caller's checks; typing has no offset.
          tapped = await this.click(
            target,
            {
              ...(options?.checks === undefined ? {} : { checks: options.checks }),
              ...(options?.settle === undefined ? {} : { settle: options.settle }),
            },
            signal,
          );
          objectId = this.lastTarget?.objectId;
        }
        let prepared: {
          status: 'ok' | 'readonly' | 'not-editable';
          selected: boolean;
          what?: string;
        };
        try {
          prepared = await this.callOn(objectId, PREPARE_TYPING_SOURCE, [mode], signal);
        } catch (err) {
          if (!isContextLost(err)) throw err;
          throw new PrismError({
            code: 'stale-node',
            message: 'The page navigated before typing could start. Find the field again.',
            cause: err,
          });
        }
        if (prepared.status === 'readonly') {
          throw new PrismError({
            code: 'not-interactable',
            reason: 'disabled',
            message: `The text field (${prepared.what ?? 'element'}) is disabled or read-only. Wait for it to become editable, or check the test data.`,
          });
        }
        if (prepared.status !== 'ok') {
          // Interim code: the protocol has no `not-editable` reason yet. Not retryable,
          // because waiting does not turn a checkbox into a text field.
          throw new PrismError({
            code: 'not-interactable',
            retryable: false,
            message:
              target === undefined
                ? `Typing needs a focused text field, but the focused element (${prepared.what ?? 'none'}) is not one. Tap the field first, or pass it as the target.`
                : `The target (${prepared.what ?? 'element'}) is not a text field, so typing would go nowhere. Target an input, textarea or contenteditable element.`,
            details: { notEditable: prepared.what ?? null },
          });
        }
        if (mode === 'replace' && prepared.selected) {
          await this.pressKeyDefinition(NAMED_KEYS['backspace'] as KeyDefinition, signal);
        }
        for (const char of text) await this.pressKeyDefinition(keyForChar(char), signal);
      } finally {
        this.releaseObjects();
      }
      return {
        at: tapped?.at ?? { x: 0, y: 0 },
        durationMs: Math.round(performance.now() - started),
        method: 'keys',
        ...(tapped?.match === undefined ? {} : { match: tapped.match }),
        ...(tapped?.actedOn === undefined ? {} : { actedOn: tapped.actedOn }),
        ...(tapped?.idle === undefined ? {} : { idle: tapped.idle }),
      };
    });

  readonly pressKey = (key: Key, options?: CallOptions): Promise<void> =>
    this.gate.run('action.pressKey', options, TIMEOUTS.call, async (signal) => {
      const definition = typeof key === 'string' ? NAMED_KEYS[key] : undefined;
      if (definition === undefined) {
        throw new PrismError({
          code: 'unsupported',
          message: `Key ${JSON.stringify(key)} has no meaning in a desktop browser. Use enter, backspace, delete, tab or escape.`,
        });
      }
      await this.pressKeyDefinition(definition, signal);
    });

  readonly navigate = (url: string, options?: CallOptions): Promise<void> =>
    this.gate.run('navigate', options, TIMEOUTS.navigate, async (signal) => {
      const loaded = new Set<string>();
      let onLoad: (() => void) | undefined;
      const off = this.cdp.on('Page.lifecycleEvent', (params, sessionId) => {
        if (sessionId !== this.sessionId || params['name'] !== 'load') return;
        loaded.add(String(params['loaderId']));
        onLoad?.();
      });
      try {
        let result: { loaderId?: string; errorText?: string };
        try {
          result = await this.send('Page.navigate', { url }, signal);
        } catch (err) {
          if (err instanceof CdpError && /invalid URL/i.test(err.detail)) {
            throw new PrismError({
              code: 'invalid-request',
              message: `Cannot open ${JSON.stringify(url)}: it is not a valid URL.`,
              details: { url, errorText: err.detail },
              cause: err,
            });
          }
          throw err;
        }
        const errorText = result.errorText;
        if (errorText !== undefined && errorText !== '') {
          // Interim codes until the protocol has `navigation-failed`: a malformed URL or
          // unsupported scheme is the caller's mistake; anything else (DNS, refused, TLS) means
          // the site under test is not reachable.
          const badUrl = BAD_URL_ERRORS.some((text) => errorText.startsWith(text));
          throw new PrismError({
            code: badUrl ? 'invalid-request' : 'app-not-running',
            message: badUrl
              ? `Cannot open ${JSON.stringify(url)}: ${errorText}. Check the URL and its scheme.`
              : `Could not load ${url}: ${errorText}. Check that the server is running and reachable.`,
            details: { url, errorText },
          });
        }
        const loaderId = result.loaderId;
        if (loaderId === undefined) return; // Same-document navigation (fragment or history API).
        if (!loaded.has(loaderId)) {
          await new Promise<void>((resolve, reject) => {
            onLoad = () => {
              if (loaded.has(loaderId)) resolve();
            };
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
      } finally {
        off();
      }
    });

  readonly screenshot = (options?: ScreenshotOptions): Promise<Screenshot> =>
    this.gate.run('screen.screenshot', options, TIMEOUTS.call, async (signal) => {
      const format = options?.format ?? 'png';
      const region = options?.region;
      const params: Record<string, unknown> = { format, captureBeyondViewport: false };
      if (format === 'jpeg' && options?.quality !== undefined) params['quality'] = options.quality;
      if (region !== undefined) {
        if (!(region.width > 0 && region.height > 0)) {
          throw new PrismError({
            code: 'invalid-request',
            message: `Screenshot region must have a positive width and height, got ${region.width}x${region.height}.`,
          });
        }
        // `clip` is in page coordinates; regions are relative to the viewport (DIP).
        const metrics = await this.send<{ cssVisualViewport: { pageX: number; pageY: number } }>(
          'Page.getLayoutMetrics',
          {},
          signal,
        );
        params['clip'] = {
          x: region.x + metrics.cssVisualViewport.pageX,
          y: region.y + metrics.cssVisualViewport.pageY,
          width: region.width,
          height: region.height,
          scale: 1,
        };
      }
      const viewport = await this.untilDocumentStable(signal, () =>
        this.evaluate<{ scale: number }>(VIEWPORT_SOURCE, signal),
      );
      const { data } = await this.send<{ data: string }>('Page.captureScreenshot', params, signal);
      const bytes = new Uint8Array(Buffer.from(data, 'base64'));
      const size = imageSize(bytes) ?? { width: 0, height: 0 };
      return {
        format,
        width: size.width,
        height: size.height,
        scale: viewport.scale,
        rotation: 0,
        ...(region === undefined ? {} : { region }),
        capturedAt: new Date().toISOString(),
        data: bytes,
      };
    });

  readonly waitForIdle = (options: WaitForIdleOptions): Promise<Idle> =>
    this.gate.run('idle.wait', options, options.maxWaitMs + TIMEOUTS.call, (signal) =>
      this.untilDocumentStable(signal, () =>
        this.settle(
          {
            maxWaitMs: options.maxWaitMs,
            ...(options.quietMs === undefined ? {} : { quietMs: options.quietMs }),
          },
          signal,
        ),
      ),
    );

  readonly close = (_options?: CallOptions): Promise<void> => {
    this.closing ??= (async () => {
      this.gate.close();
      this.snapshots.clear();
      await this.shutdown();
    })();
    return this.closing;
  };

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** The element objects of the last resolved action target (for typing after the tap). */
  private lastTarget: { objectId: string } | undefined;

  /**
   * Runs a stateless step again when the page navigates under it (the old document's context
   * is destroyed), so tree/find/idle answer for the new document. Bounded by the call's budget.
   */
  private async untilDocumentStable<T>(signal: AbortSignal, step: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await step();
      } catch (err) {
        if (!isContextLost(err) || signal.aborted) throw err;
        this.releaseObjects();
      }
    }
  }

  private send<T>(method: string, params: object, signal: AbortSignal): Promise<T> {
    return this.cdp.send<T>(method, params, { sessionId: this.sessionId, signal });
  }

  private async evaluate<T>(expression: string, signal: AbortSignal): Promise<T> {
    const response = await this.send<{
      result: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, signal);
    if (response.exceptionDetails !== undefined) {
      throw new Error(
        response.exceptionDetails.exception?.description ??
          response.exceptionDetails.text ??
          'page script failed',
      );
    }
    return response.result.value as T;
  }

  /** Calls a page function with `this` = the object (or `document` when none). */
  private async callOn<T>(
    objectId: string | undefined,
    source: string,
    args: readonly unknown[],
    signal: AbortSignal,
  ): Promise<T> {
    let target = objectId;
    if (target === undefined) {
      const doc = await this.send<{ result: { objectId?: string } }>(
        'Runtime.evaluate',
        { expression: 'document', objectGroup: 'prism' },
        signal,
      );
      target = doc.result.objectId;
    }
    const response = await this.send<{
      result: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      'Runtime.callFunctionOn',
      {
        objectId: target,
        functionDeclaration: source,
        arguments: args.map((value) =>
          typeof value === 'object' && value !== null && 'objectId' in value
            ? { objectId: (value as { objectId: string }).objectId }
            : { value },
        ),
        returnByValue: true,
        awaitPromise: true,
      },
      signal,
    );
    if (response.exceptionDetails !== undefined) {
      throw new Error(
        response.exceptionDetails.exception?.description ??
          response.exceptionDetails.text ??
          'page script failed',
      );
    }
    return response.result.value as T;
  }

  private releaseObjects(): void {
    this.lastTarget = undefined;
    void this.cdp
      .send('Runtime.releaseObjectGroup', { objectGroup: 'prism' }, { sessionId: this.sessionId })
      .catch(() => undefined);
  }

  private settle(settle: Settle, signal: AbortSignal): Promise<Idle> {
    const quietMs = settle.quietMs ?? 50;
    return this.evaluate<Idle>(`(${IDLE_SOURCE})(${quietMs}, ${settle.maxWaitMs})`, signal);
  }

  private async capture(
    signal: AbortSignal,
    options: {
      settle?: Settle;
      maxDepth?: number;
      maxNodes?: number;
      visibleOnly?: boolean;
      includeRaw?: boolean;
      rootBackendNodeId?: number;
    } = {},
  ): Promise<BuiltSnapshot> {
    const idle =
      options.settle === undefined ? undefined : await this.settle(options.settle, signal);
    const [dom, ax, metrics, inner] = await Promise.all([
      this.send<CdpCaptureSnapshot>(
        'DOMSnapshot.captureSnapshot',
        { computedStyles: [...SNAPSHOT_STYLES], includeDOMRects: true },
        signal,
      ),
      this.send<{ nodes: CdpAxNode[] }>('Accessibility.getFullAXTree', {}, signal),
      this.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>(
        'Page.getLayoutMetrics',
        {},
        signal,
      ),
      this.evaluate<{ width: number; height: number; scale: number }>(VIEWPORT_SOURCE, signal),
    ]);
    const viewport: Viewport = {
      ...inner,
      clientWidth: metrics.cssLayoutViewport.clientWidth,
      clientHeight: metrics.cssLayoutViewport.clientHeight,
    };
    const snapshotId = `${this.instanceId}.s-${++this.snapshotCounter}`;
    const built = buildSnapshot({
      dom,
      ax: ax.nodes,
      viewport,
      snapshotId,
      capturedAt: new Date().toISOString(),
      context: this.context,
      testIdAttribute: this.testIdAttribute,
      ...options,
      ...(idle === undefined ? {} : { idle }),
    });
    if (built === undefined) {
      throw new PrismError({
        code: 'stale-node',
        message: 'The node given as tree root is no longer in the page. Take a new snapshot.',
      });
    }
    this.snapshots.set(snapshotId, built);
    for (const id of this.snapshots.keys()) {
      if (this.snapshots.size <= this.snapshotRetain) break;
      this.snapshots.delete(id);
    }
    return built;
  }

  private lookup(ref: NodeRef): { built: BuiltSnapshot; entry: NodeEntry } {
    if (!ref.snapshotId.startsWith(`${this.instanceId}.`)) {
      throw new PrismError({
        code: 'stale-snapshot',
        message: `Snapshot ${ref.snapshotId} does not belong to this browser session (${this.instanceId}). Take a new snapshot.`,
      });
    }
    const built = this.snapshots.get(ref.snapshotId);
    if (built === undefined) {
      throw new PrismError({
        code: 'stale-snapshot',
        message: `Snapshot ${ref.snapshotId} is too old: this session keeps the last ${this.snapshotRetain}. Take a new snapshot.`,
      });
    }
    const entry = built.entries.get(ref.nodeId);
    if (entry === undefined) {
      throw new PrismError({
        code: 'invalid-request',
        message: `Snapshot ${ref.snapshotId} has no node ${ref.nodeId}.`,
        details: { param: 'target.node' },
      });
    }
    return { built, entry };
  }

  private async resolveLocator(
    locator: ResolvedLocator,
    signal: AbortSignal,
    options: { settle?: Settle; scope?: NodeRef } = {},
  ): Promise<{ built: BuiltSnapshot; candidates: NodeEntry[] }> {
    const strategy = locatorStrategy(locator);
    if (strategy === 'core') throw unsupportedLocator(locator.kind);
    // The scope ref may come from an older snapshot; it is followed by backend node ID.
    const scope = options.scope === undefined ? undefined : this.lookup(options.scope).entry;
    return this.untilDocumentStable(signal, async () => {
      const built = await this.capture(
        signal,
        options.settle === undefined ? {} : { settle: options.settle },
      );
      let scopeEntry: NodeEntry | undefined;
      if (scope !== undefined) {
        scopeEntry = [...built.entries.values()].find(
          (entry) => entry.backendNodeId === scope.backendNodeId,
        );
        if (scopeEntry === undefined) {
          throw new PrismError({
            code: 'stale-node',
            message: `The find scope, ${describe(scope)}, is no longer in the page. Find the scope again.`,
            details: { param: 'scope', expected: fingerprintOf(scope.node), actual: null },
          });
        }
      }
      let candidates: NodeEntry[];
      if (locator.kind === 'testId') {
        candidates = matchTestId(built, locator.value);
      } else if (locator.kind === 'css' || locator.kind === 'xpath') {
        candidates = await this.queryInBrowser(locator, built, scopeEntry, signal);
      } else {
        throw unsupportedLocator(locator.kind);
      }
      if (scopeEntry !== undefined) {
        const scopeId = scopeEntry.node.id;
        candidates = candidates.filter((entry) => isBelow(built, entry, scopeId));
      }
      return { built, candidates };
    });
  }

  /**
   * Evaluates a `css` or `xpath` locator in the page, on the scope element or the document,
   * and maps the elements to snapshot entries in document order.
   */
  private async queryInBrowser(
    locator: Extract<ResolvedLocator, { kind: 'css' | 'xpath' }>,
    built: BuiltSnapshot,
    scope: NodeEntry | undefined,
    signal: AbortSignal,
  ): Promise<NodeEntry[]> {
    if (locator.kind === 'css') return this.queryCss(locator, built, scope, signal);
    const byBackend = new Map<number, NodeEntry>();
    for (const entry of built.entries.values()) byBackend.set(entry.backendNodeId, entry);
    try {
      let contextId: string | undefined;
      if (scope === undefined) {
        const doc = await this.send<{ result: { objectId?: string } }>(
          'Runtime.evaluate',
          { expression: 'document', objectGroup: 'prism' },
          signal,
        );
        contextId = doc.result.objectId;
      } else {
        contextId = await this.resolveObject(scope.backendNodeId, scope, signal);
      }
      const evaluated = await this.send<{
        result: { objectId?: string };
        exceptionDetails?: { exception?: { description?: string }; text?: string };
      }>(
        'Runtime.callFunctionOn',
        {
          objectId: contextId,
          functionDeclaration: BROWSER_QUERY_SOURCE,
          arguments: [{ value: 'xpath' }, { value: locator.expr }],
          objectGroup: 'prism',
        },
        signal,
      );
      if (evaluated.exceptionDetails !== undefined || evaluated.result.objectId === undefined) {
        const detail =
          evaluated.exceptionDetails?.exception?.description?.split('\n')[0] ??
          evaluated.exceptionDetails?.text ??
          'no result';
        throw new PrismError({
          code: 'invalid-request',
          message: `The ${locator.kind} locator is not valid: ${detail}`,
          details: { locator },
        });
      }
      const properties = await this.send<{
        result: { name: string; value?: { objectId?: string } }[];
      }>(
        'Runtime.getProperties',
        { objectId: evaluated.result.objectId, ownProperties: true },
        signal,
      );
      const elements = properties.result.filter(
        (p) => /^\d+$/.test(p.name) && p.value?.objectId !== undefined,
      );
      // Sent together: the browser answers them back to back, so N matches cost one round trip.
      const described = await Promise.all(
        elements.map((p) =>
          this.send<{ node: { backendNodeId: number } }>(
            'DOM.describeNode',
            { objectId: p.value?.objectId },
            signal,
          ),
        ),
      );
      const candidates = new Set<NodeEntry>();
      for (const { node } of described) {
        const entry = byBackend.get(node.backendNodeId);
        if (entry !== undefined) candidates.add(entry);
      }
      const order = (entry: NodeEntry): number => Number(entry.node.id.slice(1));
      return [...candidates].sort((a, b) => order(a) - order(b));
    } finally {
      this.releaseObjects();
    }
  }

  /**
   * CSS through the DOM domain in three CDP commands whatever the number of matches: the
   * snapshot's backend node IDs are pushed to the frontend in one call, so the node IDs
   * `DOM.querySelectorAll` returns map straight back to snapshot entries (no per-match
   * `DOM.describeNode`).
   */
  private async queryCss(
    locator: Extract<ResolvedLocator, { kind: 'css' }>,
    built: BuiltSnapshot,
    scope: NodeEntry | undefined,
    signal: AbortSignal,
  ): Promise<NodeEntry[]> {
    const entries = [...built.entries.values()];
    // Sent together; the browser handles them in order, so the document is tracked first.
    const [doc, pushed] = await Promise.all([
      this.send<{ root: { nodeId: number } }>('DOM.getDocument', { depth: 0 }, signal),
      this.send<{ nodeIds: number[] }>(
        'DOM.pushNodesByBackendIdsToFrontend',
        { backendNodeIds: entries.map((entry) => entry.backendNodeId) },
        signal,
      ),
    ]);
    const byNodeId = new Map<number, NodeEntry>();
    pushed.nodeIds.forEach((nodeId, index) => {
      const entry = entries[index];
      if (nodeId !== 0 && entry !== undefined) byNodeId.set(nodeId, entry);
    });
    const scopeNodeId =
      scope === undefined ? doc.root.nodeId : pushed.nodeIds[entries.indexOf(scope)];
    if (scopeNodeId === undefined || scopeNodeId === 0) {
      throw new PrismError({
        code: 'stale-node',
        message: 'The find scope is no longer in the page. Find the scope again.',
        details: { param: 'scope' },
      });
    }
    let hits: number[];
    try {
      ({ nodeIds: hits } = await this.send<{ nodeIds: number[] }>(
        'DOM.querySelectorAll',
        { nodeId: scopeNodeId, selector: locator.selector },
        signal,
      ));
    } catch (err) {
      if (signal.aborted || !(err instanceof CdpError) || isContextLost(err)) throw err;
      throw new PrismError({
        code: 'invalid-request',
        message: `The css locator ${JSON.stringify(locator.selector)} is not a valid selector (${err.detail}).`,
        details: { locator },
        cause: err,
      });
    }
    const candidates = new Set<NodeEntry>();
    for (const nodeId of hits) {
      const entry = byNodeId.get(nodeId);
      if (entry !== undefined) candidates.add(entry);
    }
    const order = (entry: NodeEntry): number => Number(entry.node.id.slice(1));
    return [...candidates].sort((a, b) => order(a) - order(b));
  }

  private async resolveTarget(
    target: Target,
    signal: AbortSignal,
    settle: Settle | undefined,
  ): Promise<ResolvedTarget> {
    let built: BuiltSnapshot;
    let entry: NodeEntry;
    let match: ActionMatch | undefined;
    if (isNodeTarget(target)) {
      ({ built, entry } = this.lookup(target.node));
    } else if (isLocatorTarget(target)) {
      const resolved = await this.resolveLocator(
        target.locator,
        signal,
        settle === undefined ? {} : { settle },
      );
      const result = toFindResult(resolved.built, resolved.candidates, target.locator, { max: 2 });
      if (result.total === 0) {
        throw new PrismError({
          code: 'element-not-found',
          message: `No element matched the ${target.locator.kind} locator (${resolved.built.snapshot.nodeCount} nodes searched). Check the locator, or wait for the page to show it.`,
          details: { locator: target.locator },
        });
      }
      if (result.total > 1) {
        throw new PrismError({
          code: 'ambiguous',
          message: `${result.total} elements matched the ${target.locator.kind} locator; an action needs exactly one. Make it more specific or add nth.`,
          details: { locator: target.locator, found: result.total },
        });
      }
      built = resolved.built;
      const id = result.matches[0]?.node.id ?? '';
      entry = built.entries.get(id) as NodeEntry;
      match = buildMatch(built, entry, true) as ActionMatch;
    } else {
      throw new Error('point targets are handled by the caller');
    }
    let actedOn: NodeEntry | undefined;
    if (RETARGETED_ROLES.has(entry.node.role)) {
      for (let id = entry.parentId; id !== undefined; ) {
        const ancestor = built.entries.get(id);
        if (ancestor === undefined) break;
        if (ACTIONABLE_ROLES.has(ancestor.node.role)) {
          actedOn = ancestor;
          break;
        }
        id = ancestor.parentId;
      }
    }
    return { built, entry, actedOn, match };
  }

  private async resolveObject(
    backendNodeId: number,
    entry: NodeEntry,
    signal: AbortSignal,
  ): Promise<string> {
    try {
      const resolved = await this.send<{ object: { objectId: string } }>(
        'DOM.resolveNode',
        { backendNodeId, objectGroup: 'prism' },
        signal,
      );
      return resolved.object.objectId;
    } catch (err) {
      if (signal.aborted) throw err;
      throw new PrismError({
        code: 'stale-node',
        message: `${describe(entry)} is no longer in the page (it was removed or the page navigated). Re-find the element.`,
        details: { expected: fingerprintOf(entry.node), actual: null },
        cause: err,
      });
    }
  }

  private async click(
    target: Target,
    options: ActionOptions | undefined,
    signal: AbortSignal,
  ): Promise<ActionResult> {
    try {
      return await this.clickOnce(target, options, signal);
    } catch (err) {
      if (!isContextLost(err)) throw err;
      // The page navigated mid-action, so the element belongs to a document that is gone.
      // Retryable: core re-resolves on the new document.
      throw new PrismError({
        code: isLocatorTarget(target) ? 'stale-snapshot' : 'stale-node',
        message:
          'The page navigated while the action was being checked, so its target is gone. Find the element again on the new page.',
        cause: err,
      });
    }
  }

  private async clickOnce(
    target: Target,
    options: ActionOptions | undefined,
    signal: AbortSignal,
  ): Promise<ActionResult> {
    const started = performance.now();
    const checks: Checks = options?.checks ?? {};
    if (checks.within !== undefined) {
      throw new PrismError({
        code: isNodeTarget(target) || isLocatorTarget(target) ? 'invalid-request' : 'unsupported',
        message:
          'checks.within applies to point targets in hybrid apps (protocol.md §7.1); a standalone browser does not use it.',
        details: { param: 'checks.within' },
      });
    }

    if (!isNodeTarget(target) && !isLocatorTarget(target)) {
      const settle = options?.settle;
      const idle =
        settle === undefined
          ? undefined
          : await this.untilDocumentStable(signal, () => this.settle(settle, signal));
      await this.mouseClick(target.point, signal);
      return {
        at: target.point,
        durationMs: Math.round(performance.now() - started),
        ...(idle === undefined ? {} : { idle }),
      };
    }

    // A locator target is resolved on a settled snapshot; a node target settles here.
    const idle =
      options?.settle !== undefined && isNodeTarget(target)
        ? await this.settle(options.settle, signal)
        : undefined;
    const resolved = await this.resolveTarget(target, signal, options?.settle);
    // Only this call's own settle may waive the stability sample, and only it is reported. A
    // node target's snapshot may be old; a locator target's snapshot was settled by this call.
    const settled = isNodeTarget(target)
      ? idle
      : options?.settle === undefined
        ? undefined
        : resolved.built.snapshot.idle;
    const checked = resolved.actedOn ?? resolved.entry;

    const originalId = await this.resolveObject(
      resolved.entry.backendNodeId,
      resolved.entry,
      signal,
    );
    const checkedId =
      checked === resolved.entry
        ? originalId
        : await this.resolveObject(checked.backendNodeId, checked, signal);
    const stableMs = settled?.settled === true ? 0 : (checks.stableMs ?? 0);

    const [inspection, ax] = await Promise.all([
      this.callOn<Inspection>(
        checkedId,
        INSPECT_SOURCE,
        [
          { objectId: originalId },
          {
            offset: options?.offset ?? null,
            stableMs,
            testIdAttribute: this.testIdAttribute,
            deepText: isNameFromContent(resolved.entry.node.role),
          },
        ],
        signal,
      ),
      this.axFacts(resolved.entry.backendNodeId, signal),
    ]);
    this.lastTarget = { objectId: checkedId };

    const expected = fingerprintOf(resolved.entry.node);
    if (!inspection.connected) {
      throw new PrismError({
        code: 'stale-node',
        message: `${describe(resolved.entry)} is no longer in the page. Re-find the element.`,
        details: { expected, actual: null },
      });
    }
    const facts = inspection.fingerprint ?? { nativeType: '', testId: null, text: null };
    const actual = {
      role: ax.role ?? implicitRole(facts.nativeType, new Map(facts.roleAttrs ?? [])),
      nativeType: facts.nativeType,
      testId: facts.testId,
      text: facts.text,
      name: ax.name,
    };
    if (
      !rolesMatch(expected.role, actual.role) ||
      actual.nativeType !== expected.nativeType ||
      actual.testId !== expected.testId ||
      actual.text !== expected.text ||
      actual.name !== expected.name
    ) {
      throw new PrismError({
        code: 'stale-node',
        message: `${describe(resolved.entry)} from snapshot ${resolved.built.snapshot.snapshotId} now shows different content (${JSON.stringify(expected.text ?? expected.name)} became ${JSON.stringify(actual.text ?? actual.name)}). Re-find the element.`,
        details: { expected, actual },
      });
    }

    const reason = this.failedCheck(inspection, checks);
    if (reason !== undefined) {
      const what = describe(checked);
      const messages: Record<string, string> = {
        'off-screen': `${what} is outside the viewport or clipped by a scrolling container. Scroll it into view first.`,
        'not-visible': `${what} is hidden (display: none or visibility: hidden). Wait for it to appear.`,
        'zero-size': `${what} has zero width or height, so there is nothing to click.`,
        disabled: `${what} is disabled. Wait for it to become enabled, or check the test data.`,
        obscured: `${what} is covered by ${inspection.obscuredBy ?? 'another element'} at the click point. Close the overlay first.`,
        unstable: `${what} moved during the ${stableMs} ms stability check (an animation or layout shift). Retrying when it stops.`,
      };
      throw notInteractable(
        reason,
        messages[reason] ?? `${what} is not interactable (${reason}).`,
        {
          ...(inspection.obscuredBy === null || inspection.obscuredBy === undefined
            ? {}
            : { obscuredBy: inspection.obscuredBy }),
        },
      );
    }

    const at = inspection.point ?? { x: 0, y: 0 };
    await this.mouseClick(at, signal);
    const actedOn: ActedOn | undefined =
      resolved.actedOn === undefined
        ? undefined
        : {
            nodeId: resolved.actedOn.node.id,
            role: resolved.actedOn.node.role,
            nativeType: resolved.actedOn.node.nativeType,
            path: resolved.actedOn.path,
          };
    return {
      at,
      durationMs: Math.round(performance.now() - started),
      ...(resolved.match === undefined ? {} : { match: resolved.match }),
      ...(actedOn === undefined ? {} : { actedOn }),
      ...(settled === undefined ? {} : { idle: settled }),
    };
  }

  private failedCheck(inspection: Inspection, checks: Checks): NotInteractableReason | undefined {
    // Precedence of protocol.md §9.2; keyboard and system alerts do not exist on desktop web.
    if (checks.onScreen === true && inspection.offScreen === true) return 'off-screen';
    if (checks.visible === true && inspection.visible === false) return 'not-visible';
    if ((checks.visible === true || checks.onScreen === true) && inspection.zeroSize === true) {
      return 'zero-size';
    }
    if (checks.enabled === true && inspection.disabled === true) return 'disabled';
    if (checks.unobscured === true && inspection.obscured === true) return 'obscured';
    if ((checks.stableMs ?? 0) > 0 && inspection.stable === false) return 'unstable';
    return undefined;
  }

  /**
   * Role and accessible name of one node, computed like the snapshot does. `role` is undefined
   * for nodes hidden from the AX tree, whose role comes from their tag instead.
   */
  private async axFacts(
    backendNodeId: number,
    signal: AbortSignal,
  ): Promise<{ role: string | undefined; name: string | null }> {
    const { nodes } = await this.send<{ nodes: CdpAxNode[] }>(
      'Accessibility.getPartialAXTree',
      { backendNodeId, fetchRelatives: false },
      signal,
    );
    const node = nodes.find((n) => n.backendDOMNodeId === backendNodeId) ?? nodes[0];
    if (node === undefined || node.ignored || node.role?.value === undefined) {
      return { role: undefined, name: null };
    }
    return {
      role: mapAxRole(String(node.role.value)),
      name: normaliseText(String(node.name?.value ?? '')),
    };
  }

  private async mouseClick(point: Point, signal: AbortSignal): Promise<void> {
    const base = { x: point.x, y: point.y, button: 'left', modifiers: 0 };
    await this.send(
      'Input.dispatchMouseEvent',
      { ...base, type: 'mouseMoved', button: 'none' },
      signal,
    );
    await this.send(
      'Input.dispatchMouseEvent',
      { ...base, type: 'mousePressed', clickCount: 1, buttons: 1 },
      signal,
    );
    await this.send(
      'Input.dispatchMouseEvent',
      { ...base, type: 'mouseReleased', clickCount: 1, buttons: 0 },
      signal,
    );
  }

  private async pressKeyDefinition(key: KeyDefinition, signal: AbortSignal): Promise<void> {
    const common = {
      key: key.key,
      code: key.code,
      windowsVirtualKeyCode: key.keyCode,
      nativeVirtualKeyCode: key.keyCode,
    };
    await this.send(
      'Input.dispatchKeyEvent',
      key.text === undefined
        ? { ...common, type: 'rawKeyDown' }
        : { ...common, type: 'keyDown', text: key.text, unmodifiedText: key.text },
      signal,
    );
    await this.send('Input.dispatchKeyEvent', { ...common, type: 'keyUp' }, signal);
  }
}
