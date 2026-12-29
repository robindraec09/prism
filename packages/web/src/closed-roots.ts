/**
 * The incremental closed-shadow-root check (P0-06d).
 *
 * Page script cannot see closed shadow roots, so a `testId` find has to know whether the
 * document has one anywhere (a test ID inside a closed tree is only in the full snapshot).
 * Reading the whole DOM with `DOM.describeNode` (`depth: -1`, `pierce`) answers exactly, but
 * costs about 90 ms on an 8,000-node page. This module answers the same question from what
 * changed since the last answer, and falls back to the whole-DOM read whenever it cannot be
 * sure. See "Incremental closed-root check" in the package README for the design and the
 * soundness argument.
 *
 * Two scripts run in every new document of the tab, before page script
 * (`Page.addScriptToEvaluateOnNewDocument`, in every frame):
 *
 * - {@link closedRootWorldSource}, in the driver's isolated world: the per-document state, a
 *   `MutationObserver` over the document and every open shadow root, and the listeners below;
 * - {@link closedRootHookSource}, in the page's main world: wraps `attachShadow` and the
 *   streaming HTML methods, and tells the isolated world through events whose type holds a
 *   per-session secret. Events cross realms (an attach through a frame's `attachShadow` on an
 *   element of the main document reaches the main document's listeners) and worlds.
 *
 * Internal module: not part of the public API.
 */
import { randomBytes } from 'node:crypto';

import type { CdpConnection } from './cdp/connection.js';

/** Global, in the driver's isolated world, that holds the per-document check. */
const WORLD_GLOBAL = '__prismClosedRoots';

/**
 * Added elements kept between two checks before the next check gives up and reads the whole
 * DOM (a page that adds many separate subtrees between finds).
 */
export const ADDED_RAW_LIMIT = 512;

/**
 * How long a new frame target stays paused at most while the driver turns on its frame events
 * (`installClosedRootCheck`); it is resumed after this even if the answers have not come.
 */
export const FRAME_SETUP_LIMIT_MS = 2_000;

/** Added subtrees (after dropping those inside another) described one by one at most. */
export const ADDED_DESCRIBE_LIMIT = 64;

/**
 * Target types that hold no realm able to reach the page's DOM: workers, worklets, the browser,
 * tab targets, frames (an out-of-process frame is cross-site, so it cannot touch the page;
 * once it navigates to the page's site it runs in the page's process, where the hook runs), and
 * `browser_ui`: the WebUI pages of Chrome's own window (omnibox popup, reload button), which run
 * on `chrome://` origins in processes of their own, with no reference to any web page. Chrome
 * creates those in headless runs too (on CI they appear right after launch).
 */
const SAFE_TARGET_TYPES: ReadonlySet<string> = new Set([
  'iframe',
  'browser_ui',
  'worker',
  'shared_worker',
  'service_worker',
  'worklet',
  'shared_storage_worklet',
  'auction_worklet',
  'browser',
  'tab',
]);

/**
 * The main-world hook, in strict mode (so `Error.prepareStackTrace` call sites give page script
 * neither its functions nor their `this`). Every built-in it uses at call time is captured
 * when it runs, before page script, and every object it hands to the engine has a `null`
 * prototype, so getters or traps page script adds to `Object.prototype` later can neither
 * break the wrapped methods nor stop or reach around their events. It wraps, each in a `Proxy`
 * (keeps `name` and `length`):
 *
 * - `Element.prototype.attachShadow`: after a successful attach, dispatches `<secret>a`
 *   (composed) on the host;
 * - every `stream*` method of the DOM prototypes (`streamAppendHTMLUnsafe` and friends), which
 *   attach declarative shadow roots after they inserted their host, without a mutation record:
 *   before it runs, dispatches `<secret>s` on the documents it may reach;
 * - `Document.prototype.open`, `write` and `writeln` on any document but the top one, when
 *   they may start a script-created parser (the document is not loading, or has no browsing
 *   context: a removed frame's document still parses declarative roots): the same
 *   `<secret>s`. That parser can attach a declarative root to a node page script moved into
 *   the page. The top document's own parser shows in its `readyState`, and a frame's network
 *   parser in the driver's frame events;
 * - `window.open`: the same `<secret>s`, before the popup exists (the driver also stops the
 *   check for the session when the popup target appears).
 *
 * The documents it may reach are the target's, its own, and the top document of the moment it
 * ran (a removed frame has no `top` any more). Finally it dispatches `<secret>h` on its own
 * document, so the isolated world knows the hook ran before page script.
 *
 * @param secret - The per-session event-type prefix; page script cannot read this source.
 */
export function closedRootHookSource(secret: string): string {
  return String.raw`(() => {
  'use strict';
  const S = ${JSON.stringify(secret)};
  const apply = Reflect.apply;
  const define = Object.defineProperty;
  const describe = Object.getOwnPropertyDescriptor;
  const names = Object.getOwnPropertyNames;
  const test = RegExp.prototype.test;
  const dispatch = EventTarget.prototype.dispatchEvent;
  const Ev = Event;
  const P = Proxy;
  const INIT = { __proto__: null, composed: true };
  const ownerDocument = describe(Node.prototype, 'ownerDocument').get;
  const defaultView = describe(Document.prototype, 'defaultView').get;
  const readyState = describe(Document.prototype, 'readyState').get;
  const own = document;
  let topDocument = null;
  try { topDocument = top.document; } catch {}
  const tell = (target, kind) => {
    try { apply(dispatch, target, [new Ev(S + kind, INIT)]); } catch {}
  };
  const wrap = (owner, name, before, after) => {
    const d = describe(owner, name);
    if (d === undefined || typeof d.value !== 'function') return;
    d.value = new P(d.value, {
      __proto__: null,
      apply(target, self, args) {
        if (before !== undefined) before(self);
        const out = apply(target, self, args);
        if (after !== undefined) after(self);
        return out;
      },
    });
    define(owner, name, { __proto__: null, value: d.value, writable: d.writable,
      enumerable: d.enumerable, configurable: d.configurable });
  };
  wrap(Element.prototype, 'attachShadow', undefined, (host) => tell(host, 'a'));
  const taint = (self) => {
    let doc = null;
    try { doc = apply(ownerDocument, self, []); } catch {}
    if (doc === null && self !== null && self !== undefined) tell(self, 's');
    else if (doc !== null) tell(doc, 's');
    tell(own, 's');
    if (topDocument !== null) tell(topDocument, 's');
  };
  const owners = [Node, Element, ShadowRoot, DocumentFragment, Document, Range];
  for (const ctor of owners) {
    if (typeof ctor !== 'function') continue;
    for (const owner of [ctor.prototype, ctor]) {
      for (const name of names(owner)) {
        if (apply(test, /^stream/i, [name])) wrap(owner, name, taint, undefined);
      }
    }
  }
  const parserStart = (self) => {
    if (self === topDocument) return;
    let view = null;
    let state = 'complete';
    try {
      view = apply(defaultView, self, []);
      state = apply(readyState, self, []);
    } catch { return; }
    if (view === null || state !== 'loading') taint(self);
  };
  for (const name of ['open', 'write', 'writeln']) wrap(Document.prototype, name, parserStart, undefined);
  wrap(window, 'open', taint, undefined);
  tell(own, 'h');
})();`;
}

/**
 * The isolated-world side: per-document state and `check(report)`, which the driver calls
 * through {@link CLOSED_ROOT_CHECK_SOURCE} before each `testId` find. `check` answers:
 *
 * - `{ mode: 'full', gen }` (a string): read the whole DOM. `gen` is `null` when that read
 *   cannot make the document clean: the hook did not run before page script, or a parser may
 *   still attach declarative roots (the document is loading, or the hook reported a streaming
 *   method, a script-opened parser in another document, or a popup). Frames loading from the
 *   network are the driver's to track ({@link ClosedRootCache.noteFrame});
 * - `{ mode: 'added', gen }`: the document was clean at the last check and nothing seen since
 *   can have added a closed root, except the subtrees inserted since then; those come as the
 *   array's other items (an array `[json, ...elements]`; a plain string when there are none).
 *
 * The driver passes the previous check's `gen` and whether its read found a closed root; the
 * document is clean only when that `gen` is still the pending one (nothing marked it dirty in
 * between) and nothing was found.
 *
 * @param secret - The per-session event-type prefix, as in {@link closedRootHookSource}.
 */
export function closedRootWorldSource(secret: string): string {
  return String.raw`(() => {
  const S = ${JSON.stringify(secret)};
  const RAW_LIMIT = ${ADDED_RAW_LIMIT};
  const LIMIT = ${ADDED_DESCRIBE_LIMIT};
  const OPTIONS = { childList: true, subtree: true };
  const doc = document;
  const token = Math.random().toString(36).slice(2);
  let hello = false;
  let pong = false;
  let streamed = false;
  let overflow = false;
  let observing = false;
  let pending = null;
  let counter = 0;
  let added = new Set();
  const collect = (records) => {
    if (overflow) return;
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (added.size >= RAW_LIMIT) { overflow = true; added = new Set(); return; }
        added.add(node);
      }
    }
  };
  const observer = new MutationObserver(collect);
  const observeOpenRoots = (start) => {
    const stack = [start];
    while (stack.length > 0) {
      const root = stack.pop();
      const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let el = root.nodeType === 1 ? root : walker.nextNode(); el; el = walker.nextNode()) {
        const shadow = el.shadowRoot;
        if (shadow) { observer.observe(shadow, OPTIONS); stack.push(shadow); }
      }
    }
  };
  const onHello = () => { hello = true; };
  const onAttach = (event) => {
    const host = event.composedPath()[0];
    const shadow = host && host.nodeType === 1 ? host.shadowRoot : null;
    if (!shadow) { pending = null; return; }
    if (observing) observer.observe(shadow, OPTIONS);
  };
  const onStream = () => { streamed = true; pending = null; };
  const onProbe = () => { pong = true; };
  const listen = () => {
    addEventListener(S + 'h', onHello, true);
    addEventListener(S + 'a', onAttach, true);
    addEventListener(S + 's', onStream, true);
    addEventListener(S + 'p', onProbe, true);
  };
  listen();
  const outermost = () => {
    const live = new Set();
    for (const node of added) if (node.isConnected && node.ownerDocument === doc) live.add(node);
    const out = [];
    for (const node of live) {
      let inside = false;
      for (let p = node.parentNode; p; p = p.nodeType === 11 ? p.host : p.parentNode) {
        if (live.has(p)) { inside = true; break; }
      }
      if (!inside) out.push(node);
    }
    return out;
  };
  const check = (report) => {
    if (!hello) return JSON.stringify({ mode: 'full', gen: null });
    pong = false;
    dispatchEvent(new Event(S + 'p'));
    if (!pong) { listen(); pending = null; }
    const clean = pending !== null && report !== null && typeof report === 'object' &&
      report.gen === pending && report.closed === false;
    pending = null;
    const settled = !streamed && doc.readyState !== 'loading';
    if (clean && settled && observing) {
      collect(observer.takeRecords());
      if (!overflow) {
        const nodes = outermost();
        if (nodes.length <= LIMIT) {
          added = new Set();
          for (const node of nodes) observeOpenRoots(node);
          pending = token + ':' + ++counter;
          const head = JSON.stringify({ mode: 'added', gen: pending });
          return nodes.length === 0 ? head : [head, ...nodes];
        }
      }
    }
    observing = true;
    observer.observe(doc, OPTIONS);
    observeOpenRoots(doc);
    observer.takeRecords();
    added = new Set();
    overflow = false;
    if (settled) pending = token + ':' + ++counter;
    return JSON.stringify({ mode: 'full', gen: pending });
  };
  // Configurable: a frame's initial about:blank Window is reused by the same-origin document
  // that replaces it, and that document's run of this script must replace the state.
  Object.defineProperty(globalThis, ${JSON.stringify(WORLD_GLOBAL)}, {
    value: { check },
    configurable: true,
  });
})();`;
}

/**
 * Called with `Runtime.callFunctionOn` in the isolated world: runs the document's check, or
 * asks for the whole-DOM read in a document the scripts never ran in (one that existed before
 * the session installed them).
 */
export const CLOSED_ROOT_CHECK_SOURCE = `function (report) {
  const api = globalThis[${JSON.stringify(WORLD_GLOBAL)}];
  return api === undefined ? '{"mode":"full","gen":null}' : api.check(report);
}`;

/** A node of `DOM.describeNode` with `depth: -1, pierce: true` (the fields read here). */
export interface DescribedNode {
  readonly shadowRootType?: string;
  readonly children?: readonly DescribedNode[];
  readonly shadowRoots?: readonly DescribedNode[];
}

/**
 * Whether a described DOM has a closed shadow root. Frames' documents and template contents
 * are not followed: they are not part of the page's tree.
 *
 * @example
 * ```ts
 * hasClosedShadowRoot({ children: [{ shadowRoots: [{ shadowRootType: 'closed' }] }] }); // true
 * ```
 */
export function hasClosedShadowRoot(root: DescribedNode): boolean {
  const stack: DescribedNode[] = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (node.shadowRootType === 'closed') return true;
    stack.push(...(node.children ?? []), ...(node.shadowRoots ?? []));
  }
  return false;
}

/**
 * Whether launch flags may load extensions, whose isolated worlds the hook never runs in.
 *
 * @example
 * ```ts
 * mayLoadExtensions(['--load-extension=/x']); // true
 * mayLoadExtensions(['--mute-audio', '--disable-extensions']); // false
 * ```
 */
export function mayLoadExtensions(args: readonly string[]): boolean {
  return args.some((arg) => /extension/i.test(arg) && arg !== '--disable-extensions');
}

/** What {@link ClosedRootCache.hasClosedRoot} needs from the session, bound to one call. */
export interface ClosedRootIo {
  /** Sends a page-session command. */
  send<T>(method: string, params: object): Promise<T>;
  /** The isolated world's execution context in the current document, if it can be made. */
  isolatedWorld(): Promise<number | undefined>;
  /** The whole-DOM read: `DOM.describeNode` of the document, `depth: -1`, `pierce`. */
  wholeDocument(): Promise<boolean>;
}

interface CheckAnswer {
  readonly result: { type?: string; objectId?: string; value?: unknown };
  readonly exceptionDetails?: unknown;
}

interface CheckHead {
  readonly mode: 'full' | 'added';
  readonly gen: string | null;
}

/**
 * The driver's side of the incremental check, one per session. Holds the report the next
 * check passes to the page, and whether the session still allows the check at all: it stops
 * for good once a target appears whose realms the hook never ran in (a popup, another tab).
 *
 * @example
 * ```ts
 * const cache = new ClosedRootCache('TARGET1');
 * cache.noteTarget({ targetId: 'POPUP', type: 'page' });
 * cache.disabled; // 'a page target appeared (POPUP)'
 * ```
 */
export class ClosedRootCache {
  /** The per-session event-type prefix of the scripts. */
  readonly secret: string;
  /** Checks answered by the whole-DOM read, and from added subtrees only (for tests). */
  readonly stats = { whole: 0, incremental: 0, described: 0 };
  private disabledReason: string | undefined;
  private report: { gen: string; closed: boolean } | undefined;
  /**
   * Child frames whose document may be parsing ({@link noteFrame}), with the CDP session
   * that reported them (`''` for the page's own session) and the loader of their latest
   * document, when an event named it.
   */
  private readonly loadingFrames = new Map<string, { session: string; loaderId?: string }>();

  /**
   * @param ownTargetId - The session's page target, which {@link noteTarget} ignores.
   * @param secret - Event-type prefix; random by default.
   */
  constructor(
    private readonly ownTargetId: string,
    secret = `prism${randomBytes(12).toString('hex')}`,
  ) {
    this.secret = secret;
  }

  /** Why the session reads the whole DOM for every check, or `undefined` while it does not. */
  get disabled(): string | undefined {
    return this.disabledReason;
  }

  /** Stops the incremental check for the rest of the session. */
  disable(reason: string): void {
    this.disabledReason ??= reason;
    this.report = undefined;
  }

  /**
   * Notes a target from `Target.targetCreated` or `Target.targetInfoChanged`. Any other target
   * that can hold a document (a popup, with or without an opener, another tab, an
   * extension page) stops the check for good: its realms never ran the hook, and some of them
   * can reach the page (`window.opener`, a named target).
   */
  noteTarget(info: { readonly targetId?: unknown; readonly type?: unknown }): void {
    if (info.targetId === this.ownTargetId) return;
    const type = typeof info.type === 'string' ? info.type : 'unknown';
    if (!SAFE_TARGET_TYPES.has(type)) {
      this.disable(`a ${type} target appeared (${String(info.targetId)})`);
    }
  }

  /**
   * Notes a frame event of the page session. While a child frame's document is being parsed,
   * its HTML parser can attach a declarative root to a node it inserted and page script moved
   * into the page, with no mutation record in the page; so no check counts while any child
   * frame may be parsing. Frames inside shadow trees and nested frames are included, unlike
   * `window.frames`.
   *
   * Each child frame's state is that of its latest event:
   *
   * - parsing may start: `Page.frameAttached`, `Page.frameStartedLoading`, `Page.frameNavigated`
   *   and the `init` and `commit` lifecycle events. A frame that was cross-site and navigates to
   *   the page's site loads in another process at first, whose events this session never gets,
   *   and comes into the page's process when the new document commits: `frameAttached`, `init`
   *   and `frameNavigated` then arrive here, before any of its nodes can be reached;
   * - parsing is over: the `DOMContentLoaded` lifecycle event, `Page.frameStoppedLoading`, and
   *   `Page.frameDetached` (removed, or moved to another process, where it is cross-site).
   *
   * A main-frame commit (`Page.frameNavigated` without `parentId`) forgets every child frame:
   * the old document's frames are gone, and a frame still loading then gets no other event.
   *
   * Out-of-process frames are separate targets whose events never reach the page's session.
   * One of the page's origin can sit inside a cross-site frame (A > B > A) and be reached by
   * page script, so the installer auto-attaches to every frame target, paused until its
   * events are on, and passes their events here with their session. Such a frame counts as
   * loading from the moment it is attached ({@link forgetSession} drops it on detach). A frame
   * belongs to the session whose event about it started its loading last; only that session's
   * events end it. `DOMContentLoaded` ends it only for the document that started last (its
   * `loaderId`), so a late one from the frame's previous document does not.
   *
   * @param method - The event's method.
   * @param params - The event's parameters.
   * @param session - The child target's session; `''` (default) for the page's own.
   */
  noteFrame(method: string, params: Record<string, unknown>, session = ''): void {
    if (method === 'Page.frameNavigated') {
      const frame = params['frame'] as
        | { id?: unknown; parentId?: unknown; loaderId?: unknown }
        | undefined;
      if (session === '' && frame?.parentId === undefined) {
        if (frame?.id === this.ownTargetId) this.loadingFrames.clear();
        return;
      }
      if (typeof frame?.id === 'string') this.start(frame.id, session, frame.loaderId);
      return;
    }
    const frameId = params['frameId'];
    if (typeof frameId !== 'string' || (session === '' && frameId === this.ownTargetId)) return;
    const name = method === 'Page.lifecycleEvent' ? params['name'] : undefined;
    const starts =
      method === 'Page.frameAttached' ||
      method === 'Page.frameStartedLoading' ||
      name === 'init' ||
      name === 'commit';
    const ends =
      method === 'Page.frameStoppedLoading' ||
      method === 'Page.frameDetached' ||
      name === 'DOMContentLoaded';
    const loaderId = params['loaderId'];
    if (starts) {
      this.start(frameId, session, loaderId);
      return;
    }
    const entry = this.loadingFrames.get(frameId);
    // Only from the session that reported the frame last: when a frame moves to another
    // process, the old one's detach (reason `swap`) or stop can arrive after the new one's
    // start. And a DOMContentLoaded only for the latest document the frame started.
    if (!ends || entry?.session !== session) return;
    if (
      name === 'DOMContentLoaded' &&
      entry.loaderId !== undefined &&
      typeof loaderId === 'string' &&
      loaderId !== entry.loaderId
    ) {
      return;
    }
    this.loadingFrames.delete(frameId);
  }

  /**
   * Marks a frame as maybe parsing, for a session. An event without a loader keeps the one
   * the same session named last (`frameStartedLoading` can come before or after `init`).
   */
  private start(frameId: string, session: string, loaderId: unknown): void {
    const previous = this.loadingFrames.get(frameId);
    const known =
      typeof loaderId === 'string'
        ? loaderId
        : previous?.session === session
          ? previous.loaderId
          : undefined;
    this.loadingFrames.set(
      frameId,
      known === undefined ? { session } : { session, loaderId: known },
    );
  }

  /** Forgets the frames a child target's session reported, once it is detached. */
  forgetSession(session: string): void {
    for (const [frameId, entry] of this.loadingFrames) {
      if (entry.session === session) this.loadingFrames.delete(frameId);
    }
  }

  /**
   * Whether the document has a closed shadow root anywhere: the same answer as the whole-DOM
   * read, from the subtrees added since the last check when the page says that is enough.
   */
  async hasClosedRoot(io: ClosedRootIo): Promise<boolean> {
    const whole = (): Promise<boolean> => {
      this.stats.whole++;
      return io.wholeDocument();
    };
    if (this.disabledReason !== undefined) return whole();
    const executionContextId = await io.isolatedWorld();
    if (executionContextId === undefined) return whole();
    const report = this.report ?? null;
    this.report = undefined;
    const answer = await io.send<CheckAnswer>('Runtime.callFunctionOn', {
      executionContextId,
      functionDeclaration: CLOSED_ROOT_CHECK_SOURCE,
      arguments: [{ value: report }],
      objectGroup: 'prism',
    });
    if (answer.exceptionDetails !== undefined) return whole();
    let head: CheckHead;
    let added: string[] = [];
    if (typeof answer.result.value === 'string') {
      head = JSON.parse(answer.result.value) as CheckHead;
    } else if (answer.result.objectId !== undefined) {
      const { result } = await io.send<{
        result: { name: string; value?: { objectId?: string; value?: unknown } }[];
      }>('Runtime.getProperties', { objectId: answer.result.objectId, ownProperties: true });
      const items: { value?: unknown; objectId?: string }[] = [];
      for (const property of result) {
        if (/^\d+$/.test(property.name)) items[Number(property.name)] = property.value ?? {};
      }
      head = JSON.parse(String(items[0]?.value)) as CheckHead;
      added = items
        .slice(1)
        .flatMap((item) => (item.objectId === undefined ? [] : [item.objectId]));
    } else {
      return whole();
    }
    // Read after the answer, so every frame that started loading before the check counts.
    const framesLoading = this.loadingFrames.size > 0;
    let closed: boolean;
    if (head.mode === 'full' || framesLoading) {
      closed = await whole();
    } else {
      this.stats.incremental++;
      this.stats.described += added.length;
      const described = await Promise.all(
        added.map((objectId) =>
          io.send<{ node: DescribedNode }>('DOM.describeNode', {
            objectId,
            depth: -1,
            pierce: true,
          }),
        ),
      );
      closed = described.some(({ node }) => hasClosedShadowRoot(node));
      // A target that appeared while the page was asked may have attached a root unseen.
      if (this.disabledReason !== undefined) return whole();
    }
    if (head.gen !== null && !framesLoading && this.disabledReason === undefined) {
      this.report = { gen: head.gen, closed };
    }
    return closed;
  }
}

/**
 * Sets up the incremental check for a page target, before its first navigation: target
 * discovery (so a popup or another tab stops the check, see {@link ClosedRootCache.noteTarget}),
 * the frame events of the page and of every frame target, which it auto-attaches to, paused
 * until their events are on ({@link ClosedRootCache.noteFrame}; the page's `Page.enable`
 * follows),
 * and the two scripts, isolated world first so its listeners exist when the hook says hello.
 * Documents that exist already never ran the scripts, so they keep the whole-DOM read.
 *
 * @param cdp - The browser connection.
 * @param target - The page target, its flat session, and the driver's isolated world name.
 * @param args - Extra launch flags; any that may load extensions turn the check off.
 * @param signal - Aborts the setup.
 * @returns The session's cache, or `undefined` when the check is off for this session.
 *
 * @example
 * ```ts
 * const closedRoots = await installClosedRootCheck(
 *   cdp,
 *   { targetId, sessionId, worldName: 'prism' },
 *   [],
 *   signal,
 * );
 * ```
 */
export async function installClosedRootCheck(
  cdp: CdpConnection,
  target: { readonly targetId: string; readonly sessionId: string; readonly worldName: string },
  args: readonly string[],
  signal: AbortSignal,
): Promise<ClosedRootCache | undefined> {
  if (mayLoadExtensions(args)) return undefined;
  const cache = new ClosedRootCache(target.targetId);
  // The handlers below stay for the life of the connection: each launch has a connection of its
  // own, used by one session. A mode that shares one connection between sessions must remove
  // them when a session ends (`cdp.on` returns the remover), or they pile up and a sibling's
  // targets turn this session's check off.
  const note = (params: Record<string, unknown>): void => {
    const info = params['targetInfo'];
    cache.noteTarget(typeof info === 'object' && info !== null ? info : {});
  };
  cdp.on('Target.targetCreated', note);
  cdp.on('Target.targetInfoChanged', note);
  // Lifecycle events need `Page.setLifecycleEventsEnabled`, which the launcher sends with
  // `Page.enable` after this.
  const children = new Set<string>();
  const ours = (sessionId: string | undefined): boolean =>
    sessionId === target.sessionId || (sessionId !== undefined && children.has(sessionId));
  for (const method of [
    'Page.frameAttached',
    'Page.frameStartedLoading',
    'Page.frameNavigated',
    'Page.lifecycleEvent',
    'Page.frameStoppedLoading',
    'Page.frameDetached',
  ]) {
    cdp.on(method, (params, sessionId) => {
      if (ours(sessionId)) {
        cache.noteFrame(method, params, sessionId === target.sessionId ? '' : sessionId);
      }
    });
  }
  // Frame targets (out-of-process frames, and frames under them), paused at start until their
  // frame events are on and they auto-attach their own children. Other targets (the page's
  // workers and worklets) are resumed and let go at once, one round trip after they start. No
  // `filter` keeps them out: in Chrome 158 a worker that a filter excludes still waits for the
  // debugger, and nothing can resume it, so it never runs (the integration test checks this).
  // Pinned, for the page session and every frame target's session: Target.setAutoAttach
  // replaces a session's whole setting, so any other call on these sessions (WEB-4 frames or
  // workers, for example) must send these three flags and no `filter`. Without
  // waitForDebuggerOnStart frame targets run before their frame events are on and the check can
  // miss a parser; without flatten their sessions are not on this connection (README, "Frames").
  const autoAttach = Object.freeze({
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  });
  const ignore = (): undefined => undefined;
  cdp.on('Target.attachedToTarget', (params, parent) => {
    const child = params['sessionId'];
    const info = params['targetInfo'] as { targetId?: unknown; type?: unknown } | undefined;
    if (!ours(parent) || typeof child !== 'string') return;
    const resume = (): Promise<unknown> =>
      cdp.send('Runtime.runIfWaitingForDebugger', {}, { sessionId: child }).catch(ignore);
    if (info?.type !== 'iframe') {
      void resume().then(() =>
        cdp.send('Target.detachFromTarget', { sessionId: child }).catch(ignore),
      );
      return;
    }
    children.add(child);
    cache.noteFrame('Page.frameAttached', { frameId: info.targetId }, child);
    // Resumed once set up, or after FRAME_SETUP_LIMIT_MS whatever the answers, so a frame never
    // stays paused on a stalled connection. Until its events arrive it counts as loading (above),
    // so a check meanwhile reads the whole DOM.
    let timer: ReturnType<typeof setTimeout> | undefined;
    void Promise.race([
      Promise.all([
        cdp.send('Page.enable', {}, { sessionId: child }),
        cdp.send('Page.setLifecycleEventsEnabled', { enabled: true }, { sessionId: child }),
        cdp.send('Target.setAutoAttach', autoAttach, { sessionId: child }),
      ]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, FRAME_SETUP_LIMIT_MS);
        timer.unref?.();
      }),
    ])
      .catch(ignore)
      .finally(() => {
        clearTimeout(timer);
        void resume();
      });
  });
  cdp.on('Target.detachedFromTarget', (params) => {
    const child = params['sessionId'];
    if (typeof child === 'string' && children.delete(child)) cache.forgetSession(child);
  });
  const page = { sessionId: target.sessionId, signal };
  try {
    await cdp.send('Target.setDiscoverTargets', { discover: true }, { signal });
    await Promise.all([
      cdp.send('Target.setAutoAttach', autoAttach, page),
      cdp.send(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: closedRootWorldSource(cache.secret), worldName: target.worldName },
        page,
      ),
      cdp.send(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: closedRootHookSource(cache.secret) },
        page,
      ),
    ]);
  } catch (err) {
    if (signal.aborted) throw err;
    cache.disable('the scripts could not be installed');
    return undefined;
  }
  return cache;
}
