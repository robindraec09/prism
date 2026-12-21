import {
  PrismError,
  compileCookieFilter,
  registerCookieSecrets,
  isLocatorTarget,
  isNodeTarget,
  maskUrl,
  type ActedOn,
  type ActionMatch,
  type ActionOptions,
  type ActionResult,
  type CallOptions,
  type Capability,
  type Checks,
  type ContextId,
  type CookieFilter,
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
  type SessionCookie,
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
import { hasClosedShadowRoot, type ClosedRootCache, type DescribedNode } from './closed-roots.js';
import {
  expiredCookie,
  fromCdpCookie,
  restoredCookie,
  sameStoredCookie,
  storedAs,
  toCdpCookie,
  type CdpCookie,
  type CdpCookieParam,
} from './cookies.js';
import {
  BROWSER_QUERY_SOURCE,
  buildMatch,
  findResultOf,
  locatorStrategy,
  matchTestId,
  selectMatches,
  unsupportedLocator,
} from './find.js';
import { imageSize } from './image.js';
import { maskUrlsIn } from './mask.js';
import {
  FIND_CHAIN_SOURCE,
  FIND_DONE_SOURCE,
  FIND_SOURCE,
  FIND_TEXT_SOURCE,
  FOCUSED_ELEMENT_EXPRESSION,
  IDLE_SOURCE,
  INPUT_PROBE_ARM_SOURCE,
  INPUT_PROBE_READ_EXPRESSION,
  INSPECT_SOURCE,
  NEXT_FRAMES_EXPRESSION,
  PREPARE_TYPING_SOURCE,
  SNAPSHOT_FACTS_SOURCE,
  VIEWPORT_SOURCE,
} from './page-scripts.js';
import {
  buildPartialSnapshot,
  candidateState,
  chainRoles,
  pickAxNode,
  textFlags,
  type CandidateFact,
  type ChainFact,
  type PartialSnapshotInput,
} from './partial.js';
import { normaliseText } from './text.js';
import {
  SNAPSHOT_STYLES,
  buildSnapshot,
  fingerprintOf,
  implicitRole,
  isNameFromContent,
  mapAxRole,
  closedDetailsProbes,
  scrollCandidates,
  type BuiltSnapshot,
  type CdpAxNode,
  type CdpCaptureSnapshot,
  type NodeEntry,
  type Viewport,
} from './tree.js';

/** Default per-call budgets in ms (protocol.md §9.5). */
const TIMEOUTS = { call: 10_000, navigate: 30_000 } as const;

/**
 * How long a tap without `settle` waits for the cross-origin frame under its point to take
 * input before it fails as `not-interactable`/`unstable` (protocol.md §7.1, P0-27a). A fresh
 * frame normally does within a few animation frames; one that never does (its renderer
 * crashed) must not stall a tap for the whole call budget.
 */
const INPUT_READY_MAX_MS = 1_000;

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

/**
 * Scroll containers above which reading their sizes one by one costs more than DOM rects of every
 * node: the next capture then asks `DOMSnapshot` for DOM rects (P0-06c).
 */
const SCROLL_CANDIDATE_LIMIT = 200;

/** Name of the isolated world snapshot facts are read in, which also holds the closed-root state. */
export const ISOLATED_WORLD = 'prism';

/** Page-side finds tried before a page that keeps changing is answered from a snapshot. */
const PAGE_FIND_ATTEMPTS = 3;

/** Object IDs of the elements of a page array (from `Runtime.getProperties`), in index order. */
function arrayItems(properties: ReadonlyMap<string, { objectId?: string } | undefined>): string[] {
  const items: string[] = [];
  for (const [name, value] of properties) {
    if (/^\d+$/.test(name) && value?.objectId !== undefined) items[Number(name)] = value.objectId;
  }
  return items;
}

/** `Page.navigate` error texts that mean the URL itself is wrong, not the network. */
const BAD_URL_ERRORS = [
  'net::ERR_UNSAFE_PORT',
  'net::ERR_INVALID_URL',
  'net::ERR_UNKNOWN_URL_SCHEME',
  'net::ERR_DISALLOWED_URL_SCHEME',
];

/**
 * Schemes the browser loads itself as a page. `navigate` refuses any other scheme with
 * `invalid-request` before it sends anything: Chromium hands `mailto:`, `ftp:` or an unknown
 * scheme to the operating system (which can open another app), and runs `javascript:` URLs
 * in the current page.
 */
const LOADED_SCHEMES: ReadonlySet<string> = new Set([
  'http',
  'https',
  'file',
  'data',
  'about',
  'blob',
  'filesystem',
  'view-source',
  'chrome',
  'chrome-untrusted',
  'devtools',
  'edge',
]);

/**
 * The scheme of a URL, lower-cased, or `undefined` when it has none (a relative URL).
 *
 * @param url - A URL as the test gave it.
 * @returns For example `https` or `mailto`.
 *
 * @example
 * ```ts
 * urlScheme('HTTPS://shop.test/'); // 'https'
 * ```
 */
export function urlScheme(url: string): string | undefined {
  return /^\s*([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url)?.[1]?.toLowerCase();
}

/** HTTP statuses that leave the current page in place (no content to show). */
const NO_CONTENT_STATUSES: ReadonlySet<number> = new Set([204, 205]);

/**
 * What a `Page.navigate` answer means for `navigate` (protocol.md §6.3, `navigation-failed`).
 *
 * - `loads`: a new document is loading; wait for its `load` event. HTTP error statuses
 *   (404, 500) load a page, so they are here, including Chromium's own page for an error
 *   status without a body (`net::ERR_HTTP_RESPONSE_CODE_FAILURE`).
 * - `stays`: the response leaves the page in place, a download or a 204/205 status, which
 *   Chromium reports as `net::ERR_ABORTED`; `navigate` succeeds at once.
 * - `invalid-request`: a malformed URL, an unsupported scheme or a blocked port.
 * - `navigation-failed`: a network or load failure (DNS, refused or reset connection, TLS,
 *   a real abort).
 *
 * @param url - The URL as the test gave it.
 * @param result - The `Page.navigate` result.
 * @param documentStatus - The main document's response status per loader ID, as seen by the
 *   `Network` domain during the navigation.
 * @returns The outcome.
 *
 * @example
 * ```ts
 * navigationOutcome('https://shop.test/', { errorText: 'net::ERR_CONNECTION_REFUSED' }, new Map());
 * // 'navigation-failed'
 * ```
 */
export function navigationOutcome(
  url: string,
  result: { loaderId?: string; errorText?: string; isDownload?: boolean },
  documentStatus: ReadonlyMap<string, number>,
): 'loads' | 'stays' | 'invalid-request' | 'navigation-failed' {
  const errorText = result.errorText ?? '';
  if (errorText === '' || errorText === 'net::ERR_HTTP_RESPONSE_CODE_FAILURE') return 'loads';
  if (BAD_URL_ERRORS.some((text) => errorText.startsWith(text))) return 'invalid-request';
  if (errorText === 'net::ERR_ABORTED') {
    if (result.isDownload === true) return 'stays';
    const status = result.loaderId === undefined ? undefined : documentStatus.get(result.loaderId);
    if (status !== undefined && NO_CONTENT_STATUSES.has(status)) return 'stays';
    const scheme = urlScheme(url);
    if (scheme === undefined || !LOADED_SCHEMES.has(scheme)) return 'invalid-request';
  }
  return 'navigation-failed';
}

/** The `SystemInfo.getProcessInfo` type of Chromium's network service process. */
const NETWORK_SERVICE_TYPE = 'network.mojom.NetworkService';

/**
 * The process ID of the browser's out-of-process network service, from a
 * `SystemInfo.getProcessInfo` answer.
 *
 * @param answer - The `SystemInfo.getProcessInfo` result.
 * @returns The process ID; `null` when the answer lists processes but no network service (it
 *   runs inside the browser process, or it died and its successor has not started yet);
 *   `undefined` when the answer lists no processes at all.
 *
 * @example
 * ```ts
 * networkServicePid({ processInfo: [{ type: 'network.mojom.NetworkService', id: 4242 }] }); // 4242
 * ```
 */
export function networkServicePid(answer: unknown): number | null | undefined {
  const processes = (answer as { processInfo?: unknown } | undefined)?.processInfo;
  if (!Array.isArray(processes)) return undefined;
  for (const entry of processes as { type?: unknown; id?: unknown }[]) {
    if (entry?.type === NETWORK_SERVICE_TYPE && typeof entry.id === 'number') return entry.id;
  }
  return null;
}

/**
 * What `navigate` saw of the browser's network service across a load that ended in
 * `net::ERR_ABORTED` (`details.networkService` of `navigation-failed`):
 *
 * - `restarted`: the process that ran it before the load is gone or replaced.
 * - `unchanged`: the same process was listed after the load. Not proof that it lived: Chrome
 *   can still list a process that has just died.
 * - `unknown`: the browser does not report it (no `SystemInfo` domain, or the service runs
 *   inside the browser process).
 *
 * This `details` key is specific to the Chromium driver and is not listed in `protocol.md`
 * §6.3; receivers that do not know it ignore it (§5.2).
 *
 * @example
 * ```ts
 * try {
 *   await session.navigate?.('http://127.0.0.1:3000/');
 * } catch (error) {
 *   if (isPrismError(error, 'navigation-failed')) {
 *     const seen = error.details?.['networkService'] as NetworkServiceSeen | undefined;
 *     if (seen === 'restarted') console.warn('Chrome replaced its network service mid-load');
 *   }
 * }
 * ```
 */
export type NetworkServiceSeen = 'restarted' | 'unchanged' | 'unknown';

/**
 * Compares the network service before and after a load (values of {@link networkServicePid}).
 *
 * @param before - The process ID before the load.
 * @param after - The process ID after the load, or `undefined` when it was not read.
 * @returns What was seen.
 *
 * @example
 * ```ts
 * networkServiceSeen(4242, 4300); // 'restarted'
 * ```
 */
export function networkServiceSeen(
  before: number | null | undefined,
  after: number | null | undefined,
): NetworkServiceSeen {
  if (typeof before !== 'number' || after === undefined) return 'unknown';
  return after === before ? 'unchanged' : 'restarted';
}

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
  readonly browserProcess?: {
    readonly pid: number | undefined;
    readonly userDataDir: string;
    /** Resolves once Node has seen the browser process exit; settled after `close()`. */
    readonly exited: Promise<void>;
  };
  /**
   * The incremental closed-shadow-root check (P0-06d), when the launcher installed its
   * scripts before the first navigation; without it every `testId` find reads the whole DOM.
   */
  readonly closedRoots?: ClosedRootCache;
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
  /** A cross-origin frame owner is at the click point (input readiness applies). */
  readonly remoteFrame?: boolean;
  /** Typing only: `null` when the node is not a text field (protocol.md §7.4). */
  readonly textField?: { readonly readOnly: boolean } | null;
  readonly fingerprint?: {
    nativeType: string;
    testId: string | null;
    text: string | null;
    /** Attributes the implicit role depends on, for nodes hidden from the AX tree. */
    roleAttrs?: [string, string][];
  };
}

/** What `PREPARE_TYPING_SOURCE` answers (see there). */
interface PreparedTyping {
  readonly status: 'ok' | 'disabled' | 'not-editable' | 'nothing-focused' | 'cross-origin-frame';
  readonly selected: boolean;
  readonly readOnly?: boolean;
  readonly what?: string | null;
}

/** The node an error is about, as `details.found` names it (protocol.md §7.4). */
interface FoundNode {
  readonly role: string;
  readonly nativeType: string;
  readonly name: string | null;
}

/** The selected matches of a locator: `filter` and `nth` applied, cut to `max`. */
interface Located {
  readonly built: BuiltSnapshot;
  readonly matches: readonly NodeEntry[];
  /** Matches before the `max` cut. */
  readonly total: number;
}

/** Locator kinds the driver resolves itself (protocol.md §3.2). */
type DriverLocator = Extract<ResolvedLocator, { kind: 'css' | 'xpath' | 'testId' }>;

/** A `Runtime.evaluate` or `Runtime.callFunctionOn` response. */
interface CallResponse {
  readonly result: { objectId?: string; value?: unknown };
  readonly exceptionDetails?: { text?: string; exception?: { description?: string } };
}

/** One property from `Runtime.getProperties`. */
interface RemoteProperty {
  readonly name: string;
  readonly value?: { objectId?: string; value?: unknown };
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
 * A point 1 px beside `point`, inside the viewport: where the input-readiness probe moves the
 * pointer first when it is already at `point`, so the move to `point` is a real movement.
 */
function stepOff(point: Point): Point {
  return { x: point.x >= 1 ? point.x - 1 : point.x + 1, y: point.y };
}

/** `details.found` for a node of a snapshot. */
function foundOf(entry: NodeEntry): FoundNode {
  const { node } = entry;
  // Names can quote a URL (a link's text, an aria-label); mask it (§11 rule 9).
  return {
    role: node.role,
    nativeType: node.nativeType,
    name: node.name === null ? null : maskUrlsIn(node.name),
  };
}

/**
 * `not-interactable` with reason `not-editable` (protocol.md §7.4 rule 1): final, because
 * waiting cannot turn a checkbox into a text field.
 */
function notEditable(found: FoundNode, targeted: boolean): PrismError {
  const what =
    found.name === null || found.name === ''
      ? `${found.role} <${found.nativeType}>`
      : `${found.role} "${found.name}" <${found.nativeType}>`;
  return notInteractable(
    'not-editable',
    targeted
      ? `The target (${what}) is not a text field, so typing would go nowhere. Target an input, textarea or contenteditable element.`
      : `Typing needs a focused text field, but the focused element (${what}) is not one. Tap the field first, or pass it as the target.`,
    { found },
  );
}

/**
 * A live Chromium page driven over CDP: the web implementation of `DriverSession`
 * (`@prismtest/core`). Created by {@link chromium}'s `launch`.
 *
 * Phase 0 scope: `tree`, `find` (`css`, `xpath`, `testId`), `tap`, `type`, `pressKey`,
 * `navigate`, `screenshot`, `waitForIdle`, `getCookies`, `setCookies`, `clearCookies` and
 * `close`, on the main frame of one tab.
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
   * temporary profile directory, both gone after `close()`, and a promise that has settled by
   * the time `close()` resolves (check that rather than probing the PID, which Windows may
   * have given to another process).
   */
  readonly browserProcess:
    | {
        readonly pid: number | undefined;
        readonly userDataDir: string;
        /** Resolves once Node has seen the browser process exit; settled after `close()`. */
        readonly exited: Promise<void>;
      }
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
  private objectGroupCounter = 0;
  /** The next capture asks for DOM rects (the last one had many scroll containers). */
  private rectsNext = false;
  /** Execution context of the isolated world in the current document, once made. */
  private worldContext: number | undefined;
  /**
   * Where this session last moved the mouse, or `undefined` when unknown (no move yet, or a
   * move failed). The browser keeps the pointer across navigations. Used by the input-readiness
   * probe, which must make a real movement (see {@link ChromiumSession.untilFrameTakesInput}).
   */
  private pointer: Point | undefined;
  private readonly frameId: string;
  private readonly closedRoots: ClosedRootCache | undefined;
  private closing: Promise<void> | undefined;

  /** @param init - Connection, target and session details from the launcher. */
  constructor(init: ChromiumSessionInit) {
    this.cdp = init.cdp;
    this.sessionId = init.sessionId;
    this.context = `web:${init.targetId}`;
    // The main frame of a page target has the target's ID.
    this.frameId = init.targetId;
    this.instanceId = init.instanceId;
    this.info = init.info;
    this.testIdAttribute = init.testIdAttribute;
    this.snapshotRetain = Math.max(1, init.snapshotRetain ?? 4);
    this.shutdown = init.shutdown;
    this.browserProcess = init.browserProcess;
    this.closedRoots = init.closedRoots;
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
    // A new document in the main frame has no isolated world yet (snapshotFacts).
    init.cdp.on('Page.frameNavigated', (params, sessionId) => {
      const frame = params['frame'] as { id?: string; parentId?: string } | undefined;
      if (sessionId === this.sessionId && frame?.parentId === undefined) {
        this.worldContext = undefined;
      }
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
      const { built, matches, total } = await this.resolveLocator(locator, signal, {
        max: options?.max ?? 20,
        ...(options?.settle === undefined ? {} : { settle: options.settle }),
        ...(options?.scope === undefined ? {} : { scope: options.scope }),
      });
      return findResultOf(built, matches, total, options ?? {});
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
          // Focus by clicking, with the caller's checks; typing has no offset. The click
          // refuses a target that is not a text field, or is disabled or read-only, before it
          // clicks (protocol.md §7.4, §9.2).
          tapped = await this.click(
            target,
            {
              ...(options?.checks === undefined ? {} : { checks: options.checks }),
              ...(options?.settle === undefined ? {} : { settle: options.settle }),
            },
            signal,
            true,
          );
          objectId = this.lastTarget?.objectId;
        }
        let prepared: PreparedTyping;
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
        if (prepared.status !== 'ok') {
          // With a target, the click checked it already; the page can still change before
          // typing starts, so the answer is checked again.
          throw await this.typingRefused(prepared, target, signal);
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

  /**
   * Opens `url` and waits for the new document's `load` event (protocol.md §6.3).
   *
   * The `Network` domain is on only during the navigation, and `navigate` settles (resolves
   * or rejects) only once Chrome has answered `Network.disable`, so no request event of the
   * page reaches the caller afterwards. That wait counts against the call's budget: if the
   * budget runs out while waiting for that answer, the call rejects with `timeout` even
   * though the page may already have loaded.
   *
   * When Chrome's network service process dies while the page loads, Chrome aborts the load
   * (`net::ERR_ABORTED`) and starts a new service. `navigate` still fails at once with
   * `navigation-failed`, but for an `ERR_ABORTED` that is not a download, a 204/205 or a
   * same-document navigation it reads the service's process ID (`SystemInfo.getProcessInfo`)
   * before and after the load and reports what it saw in the message and in
   * `details.networkService` (`restarted`, `unchanged` or `unknown`, see
   * {@link NetworkServiceSeen}). `unchanged` means no restart was seen, not that none
   * happened. A network service that dies can also leave the load pending, so `navigate`
   * hangs until its budget and fails with `timeout`; that case is not detected.
   *
   * @param url - An absolute http, https, file, data or about URL.
   * @param options - The call's `timeoutMs` (default 30 s) and `signal`.
   * @returns Once the page loaded, or at once for a download, a 204/205 response or a
   *   same-document navigation.
   * @throws `PrismError` `invalid-request`, `navigation-failed`, `timeout` or `cancelled`.
   *
   * @example
   * ```ts
   * await session.navigate('http://localhost:3000/cart', { timeoutMs: 10_000 });
   * ```
   */
  readonly navigate = (url: string, options?: CallOptions): Promise<void> =>
    this.gate.run('navigate', options, TIMEOUTS.navigate, async (signal) => {
      // Every URL that leaves this method, in a message or in details, is masked (§11 rule 9).
      const masked = maskUrl(url);
      const loaded = new Set<string>();
      // Status of the main document's response per loader, to tell a 204/205 (the page stays)
      // from a real abort: Chromium reports both as net::ERR_ABORTED (protocol.md §6.3).
      const documentStatus = new Map<string, number>();
      let onLoad: (() => void) | undefined;
      const offLoad = this.cdp.on('Page.lifecycleEvent', (params, sessionId) => {
        if (sessionId !== this.sessionId || params['name'] !== 'load') return;
        loaded.add(String(params['loaderId']));
        onLoad?.();
      });
      const offResponse = this.cdp.on('Network.responseReceived', (params, sessionId) => {
        if (sessionId !== this.sessionId || params['type'] !== 'Document') return;
        const status = (params['response'] as { status?: unknown } | undefined)?.status;
        if (typeof status === 'number') documentStatus.set(String(params['loaderId']), status);
      });
      // The Network domain is on only until Page.navigate answers (the main document's
      // response comes before that answer), so pages do not stream request events otherwise.
      // The driver owns the domain: nothing else turns it on or off.
      let networkOn = false;
      let networkDisabled: Promise<unknown> = Promise.resolve();
      const networkOff = (): void => {
        if (!networkOn) return;
        networkOn = false;
        networkDisabled = this.cdp
          .send('Network.disable', {}, { sessionId: this.sessionId })
          .catch(() => undefined);
      };
      // Network.disable is sent as soon as Page.navigate answers, but the domain is only off
      // once Chrome answers it: until then, requests the new page makes are still reported.
      // Under load that answer can come after the page's load event, so navigate waits for it
      // before returning; otherwise a caller sees request events after navigate (P0-27).
      const untilNetworkOff = (): Promise<void> =>
        new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          const onAbort = (): void => reject(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
          void networkDisabled.then(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          });
        });
      let navigating = false;
      try {
        // Schemes the browser does not load itself are refused before anything is sent:
        // Chromium would hand `mailto:` to the system and run `javascript:` in the page.
        const scheme = urlScheme(url);
        if (scheme !== undefined && !LOADED_SCHEMES.has(scheme)) {
          throw new PrismError({
            code: 'invalid-request',
            message: `Cannot open ${JSON.stringify(masked)}: the scheme "${scheme}:" is not one a browser page loads. Use an absolute http, https, file, data or about URL (for example http://localhost:3000/ rather than localhost:3000/).`,
            details: { url: masked, scheme },
          });
        }
        networkOn = true;
        // The network service's process, to tell whether it restarted under a load that ends
        // in net::ERR_ABORTED (P0-27d). Asked alongside Network.enable, which navigate waits
        // for anyway.
        const [, serviceBefore] = await Promise.all([
          this.send('Network.enable', {}, signal),
          this.networkServiceProcess(signal),
        ]);
        let result: { loaderId?: string; errorText?: string; isDownload?: boolean };
        try {
          navigating = true;
          result = await this.send('Page.navigate', { url }, signal);
          navigating = false;
          networkOff();
        } catch (err) {
          if (err instanceof CdpError && err.code !== -1) {
            // Page.navigate answered, with an error (code -1 means the connection closed
            // instead): nothing is loading, so the domain is turned off and its answer
            // awaited as on the other paths.
            navigating = false;
            networkOff();
            await untilNetworkOff();
          }
          if (err instanceof CdpError && /invalid URL/i.test(err.detail)) {
            throw new PrismError({
              code: 'invalid-request',
              message: `Cannot open ${JSON.stringify(masked)}: it is not a valid URL.`,
              details: { url: masked, errorText: err.detail },
              cause: err,
            });
          }
          throw err;
        }
        const outcome = navigationOutcome(url, result, documentStatus);
        if (outcome === 'stays') {
          // A download or a 204/205: the page stays in place.
          await untilNetworkOff();
          return;
        }
        if (outcome === 'invalid-request' || outcome === 'navigation-failed') {
          await untilNetworkOff();
          const errorText = result.errorText ?? '';
          if (outcome === 'invalid-request') {
            throw new PrismError({
              code: outcome,
              message: `Cannot open ${JSON.stringify(masked)}: ${errorText}. Check the URL and its scheme; the browser opens http, https, file, data and about URLs on unblocked ports.`,
              details: { url: masked, errorText },
            });
          }
          const message = `Could not load ${masked}: ${errorText}. Check that the server is running and that the base URL is right; start the server before the tests (a readiness check in the runner configuration), auto-wait does not wait for servers.`;
          if (errorText !== 'net::ERR_ABORTED') {
            throw new PrismError({ code: outcome, message, details: { url: masked, errorText } });
          }
          // A load the browser cancelled (not a download or a 204/205, which `stays`). When
          // its network service process dies, Chromium aborts every request in flight this way
          // and starts a new service (the one reproduction of the PR #55 CI failure). Diagnosis
          // only: the call still fails at once, nothing is requested again.
          const serviceAfter =
            typeof serviceBefore === 'number'
              ? await this.networkServiceProcess(signal)
              : undefined;
          const networkService = networkServiceSeen(serviceBefore, serviceAfter);
          const note =
            networkService === 'restarted'
              ? ` Chrome's network service was replaced around this navigation (pid ${String(serviceBefore)} → ${serviceAfter === null ? 'none yet' : String(serviceAfter)}): it crashed or was killed, which aborts every request in flight.`
              : networkService === 'unchanged'
                ? ` No network service restart was seen (pid ${String(serviceBefore)}); another navigation of the page, or a redirect to a scheme the browser hands to another app, also cancels a load this way.`
                : '';
          throw new PrismError({
            code: outcome,
            message: message + note,
            details: { url: masked, errorText, networkService },
          });
        }
        const loaderId = result.loaderId;
        // Without a loader ID it was a same-document navigation (fragment or history API).
        if (loaderId !== undefined && !loaded.has(loaderId)) {
          await new Promise<void>((resolve, reject) => {
            onLoad = () => {
              if (loaded.has(loaderId)) resolve();
            };
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        await untilNetworkOff();
      } finally {
        offLoad();
        offResponse();
        if (navigating) {
          // Page.navigate has not answered: the call timed out or was cancelled while the
          // request was in flight. Chrome holds Network.disable until that navigation commits,
          // and every later command would queue behind it, so the navigation is stopped first.
          void this.cdp
            .send('Page.stopLoading', {}, { sessionId: this.sessionId })
            .catch(() => undefined);
        }
        networkOff();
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

  /**
   * Reads the browser's cookies over CDP `Storage.getCookies` (browser-wide, so cookies of
   * every site the session visited), filtered by `filter` (core's `compileCookieFilter`).
   * The values of the cookies returned are registered with core's `registerCookieSecrets`
   * (16 characters or more, or 8 or more under a secret-looking name), so reports mask them.
   * Partitioned (CHIPS) cookies are left out. The `Network` domain stays off: `Storage`
   * commands need no domain enabled and stream no events.
   *
   * @param filter - Which cookies, plus the call's `timeoutMs` (default 10 s) and `signal`.
   * @returns The cookies, `expires` in epoch milliseconds.
   * @throws `PrismError` `invalid-request` for an invalid filter, `timeout`, `cancelled`.
   *
   * @example
   * ```ts
   * const [sid] = await session.getCookies({ urls: ['http://localhost:3000/'], name: 'sid' });
   * ```
   */
  readonly getCookies = (filter?: CookieFilter): Promise<readonly SessionCookie[]> =>
    this.gate.run('cookies.get', filter, TIMEOUTS.call, async (signal) => {
      const matches = compileCookieFilter(filter);
      const all = (await this.storedCookies(signal)).map(fromCdpCookie);
      const cookies = matches === undefined ? all : all.filter(matches);
      registerCookieSecrets(cookies);
      return cookies;
    });

  /**
   * Sets cookies over CDP `Storage.setCookies`, all or nothing. Each cookie is first checked
   * with core's `checkSessionCookie` (types, `SameSite=None` and `__Secure-` need `secure`,
   * `__Host-` needs `secure`, host-only and path `/`), so a cookie Chrome would drop is
   * refused before anything is sent. Chrome itself refuses the whole batch only when it
   * cannot build a cookie (a `;` or control character, a size limit); a cookie it builds but
   * its store then drops is not reported. So the call reads the store back afterwards: if a
   * cookie is missing, it removes the cookies of the batch that were stored, puts back the
   * ones they replaced, and rejects. Either way the rejection is `invalid-request` naming the
   * cookies (never their values). A cookie whose `expires` is in the past removes the stored
   * cookie it matches and is not stored. The undo leaves alone cookies the batch could not have
   * changed (see `verifyCookies`), and a `timeout` or `cancelled` mid-call can leave part of the
   * batch stored. Values are registered with core's `registerCookieSecrets`, as for
   * `getCookies`.
   *
   * @param cookies - The cookies; host-only ones are set for exactly their domain.
   * @param options - The call's `timeoutMs` (default 10 s) and `signal`.
   * @throws `PrismError` `invalid-request`, `timeout`, `cancelled`.
   *
   * @example
   * ```ts
   * await session.setCookies([{ name: 'sid', value: token, domain: 'localhost', httpOnly: true }]);
   * ```
   */
  readonly setCookies = (cookies: readonly SessionCookie[], options?: CallOptions): Promise<void> =>
    this.gate.run('cookies.set', options, TIMEOUTS.call, async (signal) => {
      if (!Array.isArray(cookies)) {
        throw new PrismError({
          code: 'invalid-request',
          message:
            "setCookies() needs an array of cookies. For example: [{ name: 'sid', value: token, domain: 'localhost' }].",
          retryable: false,
          details: { param: 'cookies' },
        });
      }
      const now = Date.now();
      const params = cookies.map((c, i) => toCdpCookie(c, i, now));
      registerCookieSecrets(cookies);
      if (params.length === 0) return;
      const before = await this.storedCookies(signal);
      try {
        await this.cdp.send('Storage.setCookies', { cookies: params }, { signal });
      } catch (err) {
        // Code -1: the connection closed, which the gate reports as a crash.
        if (!(err instanceof CdpError) || err.code === -1) throw err;
        const names = params.map((p) => JSON.stringify(p.name.slice(0, 100))).join(', ');
        throw new PrismError({
          code: 'invalid-request',
          message: `The browser refused to set the cookies ${names} (${err.detail}), so none was set. Check each one: no ";", spaces or control characters in the name, value or path, and no more than 4096 bytes in a name and value together.`,
          retryable: false,
          details: { param: 'cookies', errorText: err.detail },
          cause: err,
        });
      }
      await this.verifyCookies(params, before, signal);
    });

  /**
   * Removes cookies: every one (`Storage.clearCookies`, partitioned ones included) without a
   * filter, else the ones `filter` selects, by setting each again with an expiry in the past
   * (same name, domain, path, flags, source scheme and port). A filtered clear then reads the
   * store back; a selected cookie still there unchanged is expired once more, and if it
   * survives that too the call rejects with `internal` naming it (never its value). A cookie the
   * page's server set again meanwhile, with a new value or expiry, is the server's and is left.
   *
   * @param filter - Which cookies, plus the call's `timeoutMs` (default 10 s) and `signal`.
   * @throws `PrismError` `invalid-request` for an invalid filter, `internal` when a selected
   * cookie could not be removed, `timeout`, `cancelled`.
   *
   * @example
   * ```ts
   * await session.clearCookies({ domain: 'localhost' });
   * ```
   */
  readonly clearCookies = (filter?: CookieFilter): Promise<void> =>
    this.gate.run('cookies.clear', filter, TIMEOUTS.call, async (signal) => {
      const matches = compileCookieFilter(filter);
      if (matches === undefined) {
        await this.cdp.send('Storage.clearCookies', {}, { signal });
        return;
      }
      let doomed = (await this.storedCookies(signal)).filter((c) => matches(fromCdpCookie(c)));
      for (let attempt = 0; doomed.length > 0; attempt++) {
        if (attempt === 2) {
          const which = doomed
            .slice(0, 5)
            .map((c) => `${JSON.stringify(c.name.slice(0, 100))} (${c.domain}${c.path})`)
            .join(', ');
          const more = doomed.length > 5 ? ` and ${doomed.length - 5} more` : '';
          throw new PrismError({
            code: 'internal',
            message: `clearCookies() could not remove the cookies ${which}${more}: the browser kept them after two attempts. Other selected cookies were removed. Use clearCookies() without a filter to remove every cookie.`,
            retryable: false,
            details: { cookies: doomed.map((c) => c.name.slice(0, 100)) },
          });
        }
        const targets = doomed;
        await this.cdp.send(
          'Storage.setCookies',
          { cookies: targets.map(expiredCookie) },
          { signal },
        );
        // Survivors: the same cookie, unchanged (one the server set again is not ours to remove).
        const after = await this.storedCookies(signal);
        doomed = targets.filter((c) => after.some((a) => sameStoredCookie(a, c)));
      }
    });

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
  private lastTarget: { objectId: string; entry: NodeEntry } | undefined;

  /**
   * The error for a `PREPARE_TYPING_SOURCE` answer other than `ok` (protocol.md §7.4). With a
   * target, the node is the one the click checked; without one, the focused element is looked
   * up to name it.
   */
  private async typingRefused(
    prepared: PreparedTyping,
    target: Target | undefined,
    signal: AbortSignal,
  ): Promise<PrismError> {
    const what = prepared.what ?? 'element';
    switch (prepared.status) {
      case 'disabled':
        return notInteractable(
          'disabled',
          prepared.readOnly === true
            ? `The text field (${what}) is read-only. Wait for it to become editable, or check the test data.`
            : `The text field (${what}) is disabled. Wait for it to become enabled, or check the test data.`,
          prepared.readOnly === true ? { readOnly: true } : {},
        );
      case 'nothing-focused':
        return new PrismError({
          code: 'element-not-found',
          message:
            'Typing without a target needs a focused text field, but nothing has focus. Tap the field first, or pass it as the target.',
          details: { focused: null },
        });
      case 'cross-origin-frame':
        return new PrismError({
          code: 'unsupported',
          message:
            'Focus is inside a cross-origin frame, and this driver cannot check or type into cross-origin frames yet (WEB-4). Type into fields of the page or of same-origin frames.',
          details: { feature: 'cross-origin-frame' },
        });
      default: {
        const entry = target === undefined ? undefined : this.lastTarget?.entry;
        const found = entry === undefined ? await this.focusedFound(what, signal) : foundOf(entry);
        if (found === 'closed-shadow-root') {
          // document.activeElement stops at the host of a closed shadow root: the element
          // that has focus inside it cannot be read, so it cannot be judged either.
          return new PrismError({
            code: 'unsupported',
            message:
              'Focus is inside a closed shadow root, which page script cannot read, so the driver cannot check the focused element or type into it. Pass a target outside the closed root, or use an open shadow root.',
            details: { feature: 'closed-shadow-root' },
          });
        }
        return notEditable(found, target !== undefined);
      }
    }
  }

  /**
   * Role, tag and accessible name of the focused element, for `details.found`. Falls back to
   * the tag alone when the element cannot be read any more (the page changed meanwhile).
   * `closed-shadow-root` when the element is the host of a closed shadow root, which is where
   * `activeElement` stops when focus is inside such a root.
   */
  private async focusedFound(
    what: string,
    signal: AbortSignal,
  ): Promise<FoundNode | 'closed-shadow-root'> {
    // `what` is `tag` or `tag[type=…]` (PREPARE_TYPING_SOURCE).
    const [, tag = what, type] = /^([^[]*)(?:\[type=(.*)\])?$/.exec(what) ?? [];
    const fallback: FoundNode = {
      role: implicitRole(tag, new Map(type === undefined ? [] : [['type', type]])),
      nativeType: tag,
      name: null,
    };
    try {
      const { result } = await this.send<{ result: { objectId?: string } }>(
        'Runtime.evaluate',
        { expression: FOCUSED_ELEMENT_EXPRESSION, objectGroup: 'prism' },
        signal,
      );
      if (result.objectId === undefined) return fallback;
      const { node } = await this.send<{
        node: {
          backendNodeId: number;
          localName?: string;
          attributes?: string[];
          shadowRoots?: { shadowRootType?: string }[];
        };
      }>('DOM.describeNode', { objectId: result.objectId, depth: 1, pierce: true }, signal);
      if (node.shadowRoots?.some((root) => root.shadowRootType === 'closed') === true) {
        return 'closed-shadow-root';
      }
      const attrs = new Map<string, string>();
      const list = node.attributes ?? [];
      for (let i = 0; i + 1 < list.length; i += 2) {
        attrs.set((list[i] ?? '').toLowerCase(), list[i + 1] ?? '');
      }
      const nativeType = node.localName ?? tag;
      const ax = await this.axFacts(node.backendNodeId, signal);
      return {
        role: ax.role ?? implicitRole(nativeType, attrs),
        nativeType,
        name: ax.name === null ? null : maskUrlsIn(ax.name),
      };
    } catch (err) {
      if (signal.aborted) throw err;
      return fallback;
    }
  }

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

  /**
   * After `Storage.setCookies`: checks that the store holds every cookie of the batch (the last
   * one for each name, domain and path; already-expired ones excepted). When one is missing, it
   * undoes the batch by comparing the store with `before`, limited to what the batch could have
   * changed: cookies with a name in the batch that are new or changed are removed or put back as
   * they were, and cookies that disappeared are put back when their name is in the batch
   * (replaced or expired by it) or their domain is one the batch wrote (evicted by the
   * per-domain limit). Cookies of other names that the page's server sets, renews or deletes
   * between the two reads are left as the server left them. Then it rejects with
   * `invalid-request`.
   */
  private async verifyCookies(
    params: readonly CdpCookieParam[],
    before: readonly CdpCookie[],
    signal: AbortSignal,
  ): Promise<void> {
    const key = (c: { name: string; domain: string; path: string }): string =>
      `${c.name}\u0000${c.domain}\u0000${c.path}`;
    const last = new Map<string, { param: CdpCookieParam; index: number }>();
    params.forEach((param, index) => last.set(key(param), { param, index }));
    const after = await this.storedCookies(signal);
    const readAt = Date.now();
    const missing = [...last.values()].filter(
      // expires: 1 is an already-expired cookie: it removes, it stores nothing. A cookie whose
      // expiry passed between the set and this read was stored and has expired since, as asked.
      ({ param }) =>
        param.expires !== 1 &&
        !(param.expires !== undefined && param.expires * 1000 <= readAt) &&
        !after.some((c) => storedAs(c, param)),
    );
    if (missing.length === 0) return;
    const names = new Set(params.map((p) => p.name));
    const bareHost = (domain: string): string =>
      (domain.startsWith('.') ? domain.slice(1) : domain).toLowerCase();
    const written = [...new Set(params.map((p) => bareHost(p.domain)))];
    // Same host, or one a subdomain of the other: Chrome evicts per registrable domain.
    const onWrittenDomain = (c: CdpCookie): boolean => {
      const host = bareHost(c.domain);
      return written.some((w) => host === w || host.endsWith(`.${w}`) || w.endsWith(`.${host}`));
    };
    const previous = new Map(before.map((c) => [key(c), c]));
    const now = new Set(after.map(key));
    const undo: CdpCookieParam[] = [];
    for (const c of after) {
      if (!names.has(c.name)) continue; // the batch did not write it: the page did
      const old = previous.get(key(c));
      if (old === undefined) undo.push(expiredCookie(c));
      else if (!sameStoredCookie(c, old)) undo.push(restoredCookie(old));
    }
    for (const old of before) {
      if (now.has(key(old))) continue;
      if (names.has(old.name) || onWrittenDomain(old)) undo.push(restoredCookie(old));
    }
    if (undo.length > 0) await this.cdp.send('Storage.setCookies', { cookies: undo }, { signal });
    missing.sort((a, b) => a.index - b.index);
    const which = missing
      .slice(0, 5)
      .map((m) => `cookies[${m.index}] (${JSON.stringify(m.param.name.slice(0, 100))})`)
      .join(', ');
    const more = missing.length > 5 ? ` and ${missing.length - 5} more` : '';
    throw new PrismError({
      code: 'invalid-request',
      message: `The browser did not store ${which}${more}, so none of the cookies was set (the store was put back as it was). Check the cookie's domain, path, secure and sameSite fields against the browser's cookie rules; a browser also keeps at most 180 cookies per domain.`,
      retryable: false,
      details: { param: `cookies[${String(missing[0]?.index)}]` },
    });
  }

  /**
   * The browser's unpartitioned cookies. `Storage` commands go to the browser target (no
   * session ID): this session's page lives in the browser's default context, which they read.
   */
  private async storedCookies(signal: AbortSignal): Promise<CdpCookie[]> {
    const { cookies } = await this.cdp.send<{ cookies: CdpCookie[] }>(
      'Storage.getCookies',
      {},
      { signal },
    );
    return cookies.filter((c) => c.partitionKey === undefined);
  }

  private send<T>(method: string, params: object, signal: AbortSignal): Promise<T> {
    return this.cdp.send<T>(method, params, { sessionId: this.sessionId, signal });
  }

  /**
   * The process ID of the browser's network service, as {@link networkServicePid} reads it, or
   * `undefined` when the browser does not answer (`SystemInfo` is not available).
   */
  private async networkServiceProcess(signal: AbortSignal): Promise<number | null | undefined> {
    try {
      return networkServicePid(await this.cdp.send('SystemInfo.getProcessInfo', {}, { signal }));
    } catch (err) {
      if (signal.aborted) throw err;
      return undefined;
    }
  }

  /** Evaluates in the page's main world, or in the execution context `contextId`. */
  private async evaluate<T>(
    expression: string,
    signal: AbortSignal,
    contextId?: number,
  ): Promise<T> {
    const response = await this.send<{
      result: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
        ...(contextId === undefined ? {} : { contextId }),
      },
      signal,
    );
    if (response.exceptionDetails !== undefined) {
      throw new Error(
        maskUrlsIn(
          response.exceptionDetails.exception?.description ??
            response.exceptionDetails.text ??
            'page script failed',
        ),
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
        maskUrlsIn(
          response.exceptionDetails.exception?.description ??
            response.exceptionDetails.text ??
            'page script failed',
        ),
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

  /** Viewport sizes for a snapshot: `innerWidth`/`innerHeight`, DPR and the layout viewport. */
  private async viewport(signal: AbortSignal): Promise<Viewport> {
    const [metrics, inner] = await Promise.all([
      this.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>(
        'Page.getLayoutMetrics',
        {},
        signal,
      ),
      this.evaluate<{ width: number; height: number; scale: number }>(VIEWPORT_SOURCE, signal),
    ]);
    return {
      ...inner,
      clientWidth: metrics.cssLayoutViewport.clientWidth,
      clientHeight: metrics.cssLayoutViewport.clientHeight,
    };
  }

  private nextSnapshotId(): string {
    return `${this.instanceId}.s-${++this.snapshotCounter}`;
  }

  /** Keeps a snapshot for node targets, evicting the oldest beyond `snapshotRetain` (§7.2). */
  private register(built: BuiltSnapshot): void {
    this.snapshots.set(built.snapshot.snapshotId, built);
    for (const id of this.snapshots.keys()) {
      if (this.snapshots.size <= this.snapshotRetain) break;
      this.snapshots.delete(id);
    }
  }

  /**
   * A full snapshot: `DOMSnapshot.captureSnapshot` joined with `Accessibility.getFullAXTree`.
   * `idle` is a settle result the caller already has; `settle` settles here first.
   */
  private async capture(
    signal: AbortSignal,
    options: {
      settle?: Settle;
      idle?: Idle;
      maxDepth?: number;
      maxNodes?: number;
      visibleOnly?: boolean;
      includeRaw?: boolean;
      rootBackendNodeId?: number;
    } = {},
  ): Promise<BuiltSnapshot> {
    const { settle, idle: given, ...buildOptions } = options;
    const idle = settle === undefined ? given : await this.settle(settle, signal);
    // Normally no DOM rects: they cost about as much again as the rest of the DOM capture
    // (offset, scroll and client rects of every node), and only `scrollable` reads them. The
    // sizes of the few elements that can scroll are read in the page instead, queued behind the
    // accessibility tree (P0-06c). A page with many scroll containers would need one
    // `DOM.resolveNode` each, so after a capture with more than SCROLL_CANDIDATE_LIMIT of them
    // the next capture asks for DOM rects again.
    const withRects = this.rectsNext;
    const capture = this.send<CdpCaptureSnapshot>(
      'DOMSnapshot.captureSnapshot',
      { computedStyles: [...SNAPSHOT_STYLES], ...(withRects ? { includeDOMRects: true } : {}) },
      signal,
    );
    const [dom, ax, viewport, facts] = await Promise.all([
      capture,
      this.send<{ nodes: CdpAxNode[] }>('Accessibility.getFullAXTree', {}, signal),
      this.viewport(signal),
      capture.then(async (captured) => {
        const hasRects = captured.documents[0]?.layout.scrollRects !== undefined;
        const candidates = scrollCandidates(captured);
        if (!withRects) this.rectsNext = candidates.length > SCROLL_CANDIDATE_LIMIT;
        else if (hasRects) this.rectsNext = candidates.length > SCROLL_CANDIDATE_LIMIT / 2;
        return this.snapshotFacts(
          hasRects ? [] : candidates,
          closedDetailsProbes(captured),
          signal,
        );
      }),
    ]);
    const built = buildSnapshot({
      dom,
      ax: ax.nodes,
      viewport,
      scrollSizes: facts.scrollSizes,
      detailsShown: facts.detailsShown,
      snapshotId: this.nextSnapshotId(),
      capturedAt: new Date().toISOString(),
      context: this.context,
      testIdAttribute: this.testIdAttribute,
      ...buildOptions,
      ...(idle === undefined ? {} : { idle }),
    });
    if (built === undefined) {
      throw new PrismError({
        code: 'stale-node',
        message: 'The node given as tree root is no longer in the page. Take a new snapshot.',
      });
    }
    this.register(built);
    return built;
  }

  /**
   * The execution context of the driver's isolated world in the main frame, where
   * {@link snapshotFacts} runs, so page script that redefines built-ins (`scrollHeight`,
   * `Array.prototype.map`) cannot change what the snapshot reports. Kept until a command says
   * the context is gone (a navigation); `undefined` (the page's main world) when the world
   * cannot be made.
   */
  private async isolatedWorld(signal: AbortSignal): Promise<number | undefined> {
    if (this.worldContext !== undefined) return this.worldContext;
    try {
      const { executionContextId } = await this.send<{ executionContextId?: number }>(
        'Page.createIsolatedWorld',
        { frameId: this.frameId, worldName: ISOLATED_WORLD },
        signal,
      );
      this.worldContext = executionContextId;
      return executionContextId;
    } catch (err) {
      if (signal.aborted || isContextLost(err)) throw err;
      return undefined;
    }
  }

  /**
   * What a capture without DOM rects needs from the page, read in one call in the isolated world:
   *
   * - `[scrollWidth, clientWidth, scrollHeight, clientHeight]` of the scroll candidates
   *   ({@link scrollCandidates}), by backend node ID; an element that is gone, or inside content
   *   `content-visibility: hidden` skips, is left out (not scrollable);
   * - the closed `<details>` whose content is shown anyway (`::details-content` styled visible,
   *   a closing transition), found by asking the first laid-out child of each
   *   ({@link closedDetailsProbes}).
   *
   * Uses `DOM.resolveNode` and `Runtime.callFunctionOn`, which do not enable the DOM agent. The
   * objects live in an object group of their own, released when the call ends.
   */
  private async snapshotFacts(
    scroll: readonly number[],
    details: readonly { readonly details: number; readonly child: number }[],
    signal: AbortSignal,
  ): Promise<{ scrollSizes: Map<number, readonly number[]>; detailsShown: Set<number> }> {
    const scrollSizes = new Map<number, readonly number[]>();
    const detailsShown = new Set<number>();
    const ids = [...scroll, ...details.map((d) => d.child)];
    if (ids.length === 0) return { scrollSizes, detailsShown };
    const group = `prism-facts-${++this.objectGroupCounter}`;
    const executionContextId = await this.isolatedWorld(signal);
    try {
      const resolved = await Promise.all(
        ids.map((backendNodeId) =>
          this.send<{ object: { objectId?: string } }>(
            'DOM.resolveNode',
            {
              backendNodeId,
              objectGroup: group,
              ...(executionContextId === undefined ? {} : { executionContextId }),
            },
            signal,
          ).then(
            (r) => r.object.objectId,
            (err: unknown) => {
              if (isContextLost(err)) this.worldContext = undefined;
              if (signal.aborted || isContextLost(err)) throw err;
              return undefined;
            },
          ),
        ),
      );
      const present = ids.flatMap((id, k) => {
        const objectId = resolved[k];
        return objectId === undefined ? [] : [{ id, k, objectId }];
      });
      const first = present[0];
      if (first === undefined) return { scrollSizes, detailsShown };
      const answer = await this.send<CallResponse>(
        'Runtime.callFunctionOn',
        {
          objectId: first.objectId,
          functionDeclaration: SNAPSHOT_FACTS_SOURCE,
          arguments: [
            { value: present.map((p) => (p.k < scroll.length ? 0 : 1)) },
            ...present.map((p) => ({ objectId: p.objectId })),
          ],
          returnByValue: true,
        },
        signal,
      ).catch((err: unknown) => {
        if (isContextLost(err)) this.worldContext = undefined;
        throw err;
      });
      const values = answer.result.value;
      if (answer.exceptionDetails === undefined && Array.isArray(values)) {
        present.forEach((p, n) => {
          const value: unknown = values[n];
          if (p.k < scroll.length) {
            if (Array.isArray(value)) scrollSizes.set(p.id, value as number[]);
          } else if (value === true) {
            const probe = details[p.k - scroll.length];
            if (probe !== undefined) detailsShown.add(probe.details);
          }
        });
      }
      return { scrollSizes, detailsShown };
    } finally {
      void this.cdp
        .send('Runtime.releaseObjectGroup', { objectGroup: group }, { sessionId: this.sessionId })
        .catch(() => undefined);
    }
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

  /**
   * Resolves a `css`, `xpath` or `testId` locator to its selected matches (`filter`, then `nth`,
   * cut to `max`), optionally below a scope node.
   *
   * Normally answered in the page ({@link findInPage}): no full snapshot, so the cost depends
   * on the number of matches, not on the size of the page. Falls back to a full snapshot
   * ({@link findOnSnapshot}) where page script cannot see the structure the snapshot has:
   * a closed shadow root on a match's ancestor chain, or a scope the page walk cannot reach.
   */
  private async resolveLocator(
    locator: ResolvedLocator,
    signal: AbortSignal,
    options: { max: number; settle?: Settle; scope?: NodeRef },
  ): Promise<Located> {
    if (
      locatorStrategy(locator) === 'core' ||
      (locator.kind !== 'css' && locator.kind !== 'xpath' && locator.kind !== 'testId')
    ) {
      throw unsupportedLocator(locator.kind);
    }
    const driverLocator: DriverLocator = locator;
    // The scope ref may come from an older snapshot; it is followed by backend node ID.
    const scope = options.scope === undefined ? undefined : this.lookup(options.scope).entry;
    return this.untilDocumentStable(signal, async () => {
      const idle =
        options.settle === undefined ? undefined : await this.settle(options.settle, signal);
      // A page that changes structure between the find's round trips is asked again; one that
      // keeps changing is answered from a full snapshot, which is taken in one go.
      for (let attempt = 0; attempt < PAGE_FIND_ATTEMPTS; attempt++) {
        let answer: Located | 'snapshot' | 'changed';
        try {
          answer = await this.findInPage(driverLocator, scope, options.max, idle, signal);
        } finally {
          this.releaseObjects();
        }
        if (answer === 'snapshot') break;
        if (answer !== 'changed') return answer;
      }
      return this.findOnSnapshot(driverLocator, scope, options.max, idle, signal);
    });
  }

  private scopeGone(scope: NodeEntry, cause?: unknown): PrismError {
    return new PrismError({
      code: 'stale-node',
      message: `The find scope, ${describe(scope)}, is no longer in the page. Find the scope again.`,
      details: { param: 'scope', expected: fingerprintOf(scope.node), actual: null },
      ...(cause === undefined ? {} : { cause }),
    });
  }

  /** Own properties of a page object, by name. */
  private async ownProperties(
    objectId: string | undefined,
    signal: AbortSignal,
  ): Promise<Map<string, RemoteProperty['value']>> {
    const { result } = await this.send<{ result: RemoteProperty[] }>(
      'Runtime.getProperties',
      { objectId, ownProperties: true },
      signal,
    );
    return new Map(result.map((p) => [p.name, p.value]));
  }

  /**
   * Backend node ID, closed-shadow-root flag and (for the first `withAx`) usable accessibility
   * node of page objects. All commands are sent at once, so N objects cost one round trip.
   * `DOM.describeNode` and `Accessibility.getPartialAXTree` on object IDs do not enable the DOM
   * agent.
   */
  private describeObjects(
    objectIds: readonly string[],
    withAx: number,
    signal: AbortSignal,
  ): Promise<{ backendNodeId: number; closedShadow: boolean; ax: CdpAxNode | undefined }[]> {
    return Promise.all(
      objectIds.map(async (objectId, index) => {
        const [described, ax] = await Promise.all([
          this.send<{
            node: { backendNodeId: number; shadowRoots?: { shadowRootType?: string }[] };
          }>('DOM.describeNode', { objectId, depth: 0, pierce: true }, signal),
          index < withAx
            ? this.send<{ nodes: CdpAxNode[] }>(
                'Accessibility.getPartialAXTree',
                { objectId, fetchRelatives: false },
                signal,
              )
            : undefined,
        ]);
        const { backendNodeId, shadowRoots } = described.node;
        return {
          backendNodeId,
          closedShadow: shadowRoots?.some((root) => root.shadowRootType === 'closed') ?? false,
          ax: ax === undefined ? undefined : pickAxNode(ax.nodes, backendNodeId),
        };
      }),
    );
  }

  /**
   * Answers a find in the page, without `DOMSnapshot.captureSnapshot` or
   * `Accessibility.getFullAXTree` (P0-06b):
   *
   * 1. `FIND_SOURCE` evaluates the locator and walks the normalised tree once, for document
   *    order, the scope check and `searched` (and the `testId` matches). A `testId` find also
   *    checks at the same time whether the document has a closed shadow root, because a match
   *    may sit in a closed shadow tree that page script cannot see: from the subtrees added
   *    since the last check when {@link ClosedRootCache} can, else by reading the whole DOM
   *    with `DOM.describeNode` (`pierce`, no DOM agent).
   * 2. The host applies `filter` and `nth` and cuts to `max`. `enabled` comes from the page
   *    where it is certain; only the other candidates get a partial accessibility node.
   * 3. `FIND_CHAIN_SOURCE` returns the selected matches and their ancestors with their DOM
   *    facts; one `DOM.describeNode` and one `Accessibility.getPartialAXTree` per element give
   *    backend IDs, closed shadow roots and roles, names and states.
   * 4. `FIND_TEXT_SOURCE` computes their text once roles are known.
   *
   * The result is a partial snapshot (`partial.ts`), registered like any other, so node refs,
   * staleness checks and scopes work on it as on a `tree()` snapshot.
   *
   * @returns The matches; `'snapshot'` when the page cannot answer exactly (closed shadow roots,
   *   unreachable scope), so the caller takes a full snapshot; `'changed'` when the page changed
   *   structurally between the round trips, so the caller asks again.
   */
  private async findInPage(
    locator: DriverLocator,
    scope: NodeEntry | undefined,
    max: number,
    idle: Idle | undefined,
    signal: AbortSignal,
  ): Promise<Located | 'snapshot' | 'changed'> {
    const testIdAttribute = this.testIdAttribute.toLowerCase();
    const documentObject = async (): Promise<string | undefined> => {
      const doc = await this.send<CallResponse>(
        'Runtime.evaluate',
        { expression: 'document', objectGroup: 'prism' },
        signal,
      );
      return doc.result.objectId;
    };
    const contextObject = async (): Promise<string | undefined> => {
      if (scope === undefined) return documentObject();
      try {
        const resolved = await this.send<{ object: { objectId: string } }>(
          'DOM.resolveNode',
          { backendNodeId: scope.backendNodeId, objectGroup: 'prism' },
          signal,
        );
        return resolved.object.objectId;
      } catch (err) {
        if (signal.aborted || isContextLost(err)) throw err;
        throw this.scopeGone(scope, err);
      }
    };
    // Sent together with the query: whether the document has a closed shadow root anywhere.
    const wholeDocument = async (): Promise<boolean> => {
      const { node } = await this.send<{ node: DescribedNode }>(
        'DOM.describeNode',
        { objectId: await documentObject(), depth: -1, pierce: true },
        signal,
      );
      return hasClosedShadowRoot(node);
    };
    const closedRoots = (): Promise<boolean> =>
      this.closedRoots === undefined
        ? wholeDocument()
        : this.closedRoots.hasClosedRoot({
            send: (method, params) => this.send(method, params, signal),
            isolatedWorld: () => this.isolatedWorld(signal),
            wholeDocument,
          });
    const [contextId, viewport] = await Promise.all([contextObject(), this.viewport(signal)]);
    const query =
      locator.kind === 'css'
        ? locator.selector
        : locator.kind === 'xpath'
          ? locator.expr
          : locator.value;
    const [evaluated, closed] = await Promise.all([
      this.send<CallResponse>(
        'Runtime.callFunctionOn',
        {
          objectId: contextId,
          functionDeclaration: FIND_SOURCE,
          arguments: [
            { value: locator.kind },
            { value: query },
            { value: testIdAttribute },
            { value: scope !== undefined },
          ],
          objectGroup: 'prism',
        },
        signal,
      ),
      locator.kind === 'testId' ? closedRoots() : false,
    ]);
    const found = evaluated.result.objectId;
    if (evaluated.exceptionDetails !== undefined || found === undefined) {
      const detail =
        evaluated.exceptionDetails?.exception?.description?.split('\n')[0] ??
        evaluated.exceptionDetails?.text ??
        'no result';
      throw new PrismError({
        code: 'invalid-request',
        message: `The ${locator.kind} locator is not valid: ${maskUrlsIn(detail)}`,
        details: { locator },
      });
    }
    try {
      // A test ID may also be inside a closed shadow tree, which only the snapshot has.
      if (closed) return 'snapshot';
      return await this.answerInPage(locator, found, max, idle, viewport, testIdAttribute, signal);
    } finally {
      // Stops the walk's mutation observer; no need to wait (commands run in order).
      void this.cdp
        .send(
          'Runtime.callFunctionOn',
          { objectId: found, functionDeclaration: FIND_DONE_SOURCE },
          { sessionId: this.sessionId },
        )
        .catch(() => undefined);
    }
  }

  /** Steps 2 to 4 of {@link findInPage}, on the object `FIND_SOURCE` returned. */
  private async answerInPage(
    locator: DriverLocator,
    found: string,
    max: number,
    idle: Idle | undefined,
    viewport: Viewport,
    testIdAttribute: string,
    signal: AbortSignal,
  ): Promise<Located | 'snapshot' | 'changed'> {
    const foundProps = await this.ownProperties(found, signal);
    const facts = JSON.parse(String(foundProps.get('facts')?.value)) as {
      searched: number;
      scopeFound: boolean;
      cands: CandidateFact[];
    };
    // A scope the walk did not reach is gone, or inside a closed shadow tree: the snapshot knows.
    if (!facts.scopeFound) return 'snapshot';

    // `enabled` is certain in the page for most candidates; the rest ask the AX tree.
    const candidateAx = new Map<number, CdpAxNode | undefined>();
    if (locator.filter?.enabled !== undefined) {
      const unsure = facts.cands.flatMap((fact, index) =>
        fact.d === 1 || fact.en === 0 || fact.en === 1 ? [] : [index],
      );
      if (unsure.length > 0) {
        const items = arrayItems(
          await this.ownProperties(foundProps.get('cands')?.objectId, signal),
        );
        const described = await this.describeObjects(
          unsure.map((index) => items[index] ?? ''),
          unsure.length,
          signal,
        );
        unsure.forEach((index, k) => candidateAx.set(index, described[k]?.ax));
      }
    }
    const selected = selectMatches(
      facts.cands.map((_, index) => index),
      locator,
      (index) => candidateState(facts.cands[index] ?? {}, viewport, candidateAx.get(index)),
    );
    const chosen = selected.slice(0, Math.max(0, max));
    const partial = (): Omit<PartialSnapshotInput, 'chain' | 'roles' | 'texts' | 'matches'> => ({
      viewport,
      snapshotId: this.nextSnapshotId(),
      capturedAt: new Date().toISOString(),
      context: this.context,
      testIdAttribute,
      searched: facts.searched,
      ...(idle === undefined ? {} : { idle }),
    });
    if (chosen.length === 0) {
      const { built } = buildPartialSnapshot({
        ...partial(),
        chain: [],
        roles: [],
        texts: [],
        matches: [],
      });
      this.register(built);
      return { built, matches: [], total: selected.length };
    }

    const chainObject = await this.send<CallResponse>(
      'Runtime.callFunctionOn',
      {
        objectId: found,
        functionDeclaration: FIND_CHAIN_SOURCE,
        arguments: [{ value: chosen }, { value: testIdAttribute }],
        objectGroup: 'prism',
      },
      signal,
    );
    const chainId = chainObject.result.objectId;
    // The scripts only fail on a page that moved under them (a node detached mid-walk).
    if (chainObject.exceptionDetails !== undefined || chainId === undefined) return 'changed';
    const chainProps = await this.ownProperties(chainId, signal);
    if (chainProps.get('changed')?.value !== false) return 'changed';
    const chainLength = Number(chainProps.get('chain')?.value ?? 0);
    const chainFacts = JSON.parse(String(chainProps.get('facts')?.value)) as {
      nodes: ChainFact[];
      matches: number[];
    };
    const described = await this.describeObjects(arrayItems(chainProps), chainLength, signal);
    // Page script sees neither closed shadow trees nor which light children they slot, so the
    // structure around such a host (paths, counts, unassigned children) comes from a snapshot.
    if (described.some((d) => d.closedShadow)) return 'snapshot';
    const chain = chainFacts.nodes.map((nodeFacts, index) => ({
      facts: nodeFacts,
      backendNodeId: described[index]?.backendNodeId ?? -1,
      ax: described[index]?.ax,
    }));
    const roles = chainRoles(chain);
    const text = await this.send<CallResponse>(
      'Runtime.callFunctionOn',
      {
        objectId: chainId,
        functionDeclaration: FIND_TEXT_SOURCE,
        arguments: [{ value: textFlags(chain, roles) }],
        returnByValue: true,
      },
      signal,
    );
    const texts = text.result.value;
    if (text.exceptionDetails !== undefined || !Array.isArray(texts)) return 'changed';
    const { built, matches } = buildPartialSnapshot({
      ...partial(),
      chain,
      roles,
      texts: texts as (string | null)[],
      matches: chainFacts.matches,
    });
    this.register(built);
    return { built, matches, total: selected.length };
  }

  /**
   * Answers a find on a full snapshot: the fallback of {@link findInPage}. The snapshot is not
   * cut at `maxNodes`, because `element.find` has no such limit.
   */
  private async findOnSnapshot(
    locator: DriverLocator,
    scope: NodeEntry | undefined,
    max: number,
    idle: Idle | undefined,
    signal: AbortSignal,
  ): Promise<Located> {
    const built = await this.capture(signal, {
      maxNodes: Number.POSITIVE_INFINITY,
      ...(idle === undefined ? {} : { idle }),
    });
    let scopeEntry: NodeEntry | undefined;
    if (scope !== undefined) {
      scopeEntry = [...built.entries.values()].find(
        (entry) => entry.backendNodeId === scope.backendNodeId,
      );
      if (scopeEntry === undefined) throw this.scopeGone(scope);
    }
    let candidates =
      locator.kind === 'testId'
        ? matchTestId(built, locator.value)
        : await this.queryInBrowser(locator, built, scopeEntry, signal);
    if (scopeEntry !== undefined) {
      const scopeId = scopeEntry.node.id;
      candidates = candidates.filter((entry) => isBelow(built, entry, scopeId));
    }
    const selected = selectMatches(candidates, locator, (entry) => entry.node);
    return { built, matches: selected.slice(0, Math.max(0, max)), total: selected.length };
  }

  /**
   * Evaluates a `css` or `xpath` locator in the page, on the scope element or the document,
   * and maps the elements to snapshot entries in document order.
   *
   * Uses only the Runtime domain plus `DOM.describeNode`/`DOM.resolveNode` on object handles,
   * which do not enable the DOM agent. `DOM.getDocument` or `DOM.pushNodesByBackendIdsToFrontend`
   * would enable it, after which the browser streams every DOM mutation of the page to us
   * (hundreds of KB/s on a busy page) and pushes the node tree with `DOM.setChildNodes`.
   */
  private async queryInBrowser(
    locator: Extract<ResolvedLocator, { kind: 'css' | 'xpath' }>,
    built: BuiltSnapshot,
    scope: NodeEntry | undefined,
    signal: AbortSignal,
  ): Promise<NodeEntry[]> {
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
          arguments: [
            { value: locator.kind },
            { value: locator.kind === 'css' ? locator.selector : locator.expr },
          ],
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
          message: `The ${locator.kind} locator is not valid: ${maskUrlsIn(detail)}`,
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
      const resolved = await this.resolveLocator(target.locator, signal, {
        max: 1,
        ...(settle === undefined ? {} : { settle }),
      });
      if (resolved.total === 0) {
        throw new PrismError({
          code: 'element-not-found',
          message: `No element matched the ${target.locator.kind} locator (${resolved.built.snapshot.nodeCount} nodes searched). Check the locator, or wait for the page to show it.`,
          details: { locator: target.locator },
        });
      }
      if (resolved.total > 1) {
        throw new PrismError({
          code: 'ambiguous',
          message: `${resolved.total} elements matched the ${target.locator.kind} locator; an action needs exactly one. Make it more specific or add nth.`,
          details: { locator: target.locator, found: resolved.total },
        });
      }
      built = resolved.built;
      entry = resolved.matches[0] as NodeEntry;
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

  /**
   * Checks and clicks a target. With `typing`, it first refuses a target that is not a text
   * field (`not-editable`) and treats a disabled or read-only one as `disabled` whatever the
   * checks say (protocol.md §7.4), so it never clicks a node it would not type into.
   */
  private async click(
    target: Target,
    options: ActionOptions | undefined,
    signal: AbortSignal,
    typing = false,
  ): Promise<ActionResult> {
    try {
      return await this.clickOnce(target, options, signal, typing);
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
    typing: boolean,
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
      // Settle for a point target also covers input readiness of the frame under the point
      // (protocol.md §7.1); it runs with or without `settle`, within what settle left.
      const moved = await this.untilFrameTakesInput(
        target.point,
        ChromiumSession.readinessBudget(settle, idle),
        true,
        signal,
      );
      await this.mouseClick(target.point, signal, moved);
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
            typing,
          },
        ],
        signal,
      ),
      this.axFacts(resolved.entry.backendNodeId, signal),
    ]);
    this.lastTarget = { objectId: checkedId, entry: checked };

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

    // Editability comes after re-resolution and retargeting, before the §9.2 list: waiting
    // cannot turn a checkbox into a text field (protocol.md §7.4, §9.2).
    if (typing && !inspection.textField) throw notEditable(foundOf(checked), true);
    const readOnly =
      typing && inspection.disabled !== true && inspection.textField?.readOnly === true;
    const reason = this.failedCheck(inspection, checks, typing);
    if (reason !== undefined) {
      const what = describe(checked);
      const messages: Record<string, string> = {
        'off-screen': `${what} is outside the viewport or clipped by a scrolling container. Scroll it into view first.`,
        'not-visible': `${what} is hidden (display: none or visibility: hidden). Wait for it to appear.`,
        'zero-size': `${what} has zero width or height, so there is nothing to click.`,
        disabled: readOnly
          ? `${what} is read-only. Wait for it to become editable, or check the test data.`
          : `${what} is disabled. Wait for it to become enabled, or check the test data.`,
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
          ...(reason === 'disabled' && readOnly ? { readOnly: true } : {}),
        },
      );
    }

    const at = inspection.point ?? { x: 0, y: 0 };
    const moved =
      inspection.remoteFrame === true &&
      (await this.untilFrameTakesInput(
        at,
        ChromiumSession.readinessBudget(options?.settle, settled),
        false,
        signal,
      ));
    await this.mouseClick(at, signal, moved);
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

  private failedCheck(
    inspection: Inspection,
    checks: Checks,
    typing: boolean,
  ): NotInteractableReason | undefined {
    // Precedence of protocol.md §9.2; keyboard and system alerts do not exist on desktop web.
    if (checks.onScreen === true && inspection.offScreen === true) return 'off-screen';
    if (checks.visible === true && inspection.visible === false) return 'not-visible';
    if ((checks.visible === true || checks.onScreen === true) && inspection.zeroSize === true) {
      return 'zero-size';
    }
    // Typing always needs an editable field: a disabled or read-only one is `disabled` at its
    // place in the list (protocol.md §7.4 rule 2), whether or not `enabled` was asked for.
    if (typing && (inspection.disabled === true || inspection.textField?.readOnly === true)) {
      return 'disabled';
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

  /**
   * Input readiness (protocol.md §7.1, P0-27a). A cross-origin frame runs out of process, and
   * the browser routes input to it only once its compositor has submitted hit-test data; until
   * then a press over the frame reaches the document holding the frame owner, on the owner.
   * Neither the frame's script having run nor two of its animation frames guarantee this (P0-27
   * measured 27/100 and 1/200 presses in the parent). So when a cross-origin frame is under the
   * point, the driver moves the mouse there and checks, in the isolated world, whether the move
   * reached the document holding the owner: the browser's own routing decision, which the press
   * that follows gets too. If the move landed there, it waits two animation frames and probes
   * again, for up to `budgetMs` (at least one probe). A frame that is still not taking input
   * then fails the action as `not-interactable` with reason `unstable` (retryable, so core's
   * auto-wait tries again) rather than pressing in the wrong document.
   *
   * Readiness is read from the absence of an event, so every probe is a real movement: a move
   * to where the pointer already is may not produce a `mousemove` at all, which would read as
   * "routed into the frame". Before a probe whose pointer is at the point, or unknown, the
   * pointer first steps 1 px off it (before the listener is armed, so that step is not
   * counted). A frame that takes input therefore sees one extra `mousemove` 1 px from the point
   * on a retry. Known false "ready": a page listener for `mousemove` in the capture phase on
   * the holding window, added before the probe's, that calls `stopImmediatePropagation()`
   * keeps the probe from seeing the move; the press then goes where the browser routes it, as
   * before P0-27a.
   *
   * Without an isolated world (`Page.createIsolatedWorld` failed for a reason other than a
   * navigation) the driver does not probe in the page's main world, where page script could
   * fake or hide events; readiness is unknown and the press goes ahead as before P0-27a, so it
   * may reach the document holding a fresh frame. Failing as `unstable` instead would fail
   * every point tap on such a page, frame or not, since the driver cannot even tell whether a
   * frame is there.
   *
   * With `settle` on a page that never goes idle, the idle wait uses all of `settle.maxWaitMs`
   * and readiness gets one probe only: a frame that is not taking input at that instant fails
   * the attempt as `unstable`, and core's auto-wait tries again.
   *
   * Answers whether the mouse is already at the point (a probe moved it there), so the click
   * need not move it again: a ready frame sees the same events as without the probe.
   *
   * Costs one `Runtime.evaluate` for a point target with no such frame, and nothing for a node
   * target with none (`INSPECT_SOURCE` reports `remoteFrame`). Uses neither the DOM agent nor
   * frame targets. Not covered: an out-of-process frame nested in another one (the probe sees
   * only the outer frame), and a frame whose first document has not committed yet (its owner
   * still holds the same-origin initial `about:blank`). With `followNavigation` (point targets),
   * a navigation during the probe probes the new document, within the same budget (a page that
   * keeps navigating fails as `unstable` when it ends); otherwise the context-lost error
   * propagates, so a node target becomes `stale-node`.
   */
  private async untilFrameTakesInput(
    point: Point,
    budgetMs: number,
    followNavigation: boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    const deadline = performance.now() + budgetMs;
    const unstable = (why: string): PrismError =>
      notInteractable(
        'unstable',
        `The cross-origin frame at (${point.x}, ${point.y}) is not taking input yet: ${why} (waited ${Math.round(budgetMs)} ms). Retrying; if it persists, the frame's renderer may have crashed or the frame may be inert.`,
        { frame: 'not-taking-input', point },
      );
    // The mouse is at the point because this call moved it there.
    let moved = false;
    // A retry probe: a frame was under the point, and the pointer is still on it.
    let retry = false;
    for (;;) {
      try {
        const contextId = await this.isolatedWorld(signal);
        // No isolated world: readiness is unknown; never probe in the main world.
        if (contextId === undefined) return moved;
        const inWorld = <T>(expression: string): Promise<T> =>
          this.evaluate<T>(expression, signal, contextId);
        const arm = (): Promise<boolean> =>
          inWorld<boolean>(`(${INPUT_PROBE_ARM_SOURCE})(${point.x}, ${point.y})`);
        if (retry) {
          // Step off before arming: the last probe left the pointer on the point.
          moved = false;
          await this.moveMouse(stepOff(point), signal);
        }
        // Arm first, so a point with no such frame costs one call and no extra move.
        if ((await arm()) !== true) return moved;
        if (!this.pointerAwayFrom(point)) {
          // The move to the point must be a real movement: step off, then arm again so the
          // step is not counted.
          moved = false;
          await this.moveMouse(stepOff(point), signal);
          if ((await arm()) !== true) return false;
        }
        let notYet: boolean;
        try {
          await this.moveMouse(point, signal);
          moved = true;
          notYet = (await inWorld<boolean>(INPUT_PROBE_READ_EXPRESSION)) === true;
        } catch (err) {
          // Best effort: take the listener down again; the context may be gone, or the call
          // cancelled, so this neither waits nor reports.
          if (!isContextLost(err)) {
            this.evaluate(INPUT_PROBE_READ_EXPRESSION, AbortSignal.timeout(1_000), contextId).catch(
              () => undefined,
            );
          }
          throw err;
        }
        if (!notYet) return true;
        if (performance.now() >= deadline) {
          throw unstable('the browser still sends input there to the page that holds the frame');
        }
        await inWorld(NEXT_FRAMES_EXPRESSION);
        retry = true;
      } catch (err) {
        if (!followNavigation || signal.aborted || !isContextLost(err)) throw err;
        // The page navigated under the probe: probe the new document, within the same budget.
        this.worldContext = undefined;
        moved = false;
        retry = false;
        if (performance.now() >= deadline) {
          throw unstable('the page kept navigating while the driver waited for it');
        }
      }
    }
  }

  /** Whether the pointer is known to be somewhere other than `point`. */
  private pointerAwayFrom(point: Point): boolean {
    return this.pointer !== undefined && (this.pointer.x !== point.x || this.pointer.y !== point.y);
  }

  /** Moves the mouse to `point`, keeping track of where the pointer is. */
  private async moveMouse(point: Point, signal: AbortSignal): Promise<void> {
    this.pointer = undefined;
    await this.send(
      'Input.dispatchMouseEvent',
      { x: point.x, y: point.y, type: 'mouseMoved', button: 'none', modifiers: 0 },
      signal,
    );
    this.pointer = { x: point.x, y: point.y };
  }

  /**
   * How long input readiness may wait (protocol.md §7.1): what is left of the action's
   * `settle.maxWaitMs` after its idle wait, else {@link INPUT_READY_MAX_MS}.
   */
  private static readinessBudget(settle: Settle | undefined, idle: Idle | undefined): number {
    if (settle === undefined) return INPUT_READY_MAX_MS;
    return Math.max(0, settle.maxWaitMs - (idle?.waitedMs ?? 0));
  }

  /** Moves to the point (unless the mouse is already there), presses and releases. */
  private async mouseClick(point: Point, signal: AbortSignal, moved = false): Promise<void> {
    const base = { x: point.x, y: point.y, button: 'left', modifiers: 0 };
    if (!moved) await this.moveMouse(point, signal);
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
