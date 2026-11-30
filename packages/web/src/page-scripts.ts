/**
 * JavaScript that runs inside the page. Kept as source strings (not functions turned into
 * strings) so no build tool can rewrite them into something that needs helpers the page lacks.
 */
import { NORMALISE_TEXT_SOURCE } from './text.js';
import { FORM_CONTROL_TAGS, SCROLLING_OVERFLOW, SKIPPED_TAGS } from './tree.js';

/**
 * In-page helpers that walk the normalised tree the way `buildSnapshot` does on a
 * `DOMSnapshot.captureSnapshot` capture, which follows the flat tree for author shadow roots: a
 * host's children are its shadow root's children, a slot's children are its assigned nodes (or
 * its fallback content when nothing is assigned), unassigned light children of a host are not in
 * the tree, and user-agent shadow roots (form controls, `<details>`) are invisible, so their
 * light children stay where they are. `SKIPPED` tags are left out with their subtrees.
 *
 * Page script cannot see closed shadow roots; the driver detects them with `DOM.describeNode`
 * and falls back to a full snapshot (see `ChromiumSession`).
 */
const FLAT_TREE_SOURCE = String.raw`
  const SKIPPED = new Set(${JSON.stringify([...SKIPPED_TAGS])});
  const tagOf = (el) => el.nodeName.toLowerCase();
  const flatChildNodes = (n) => {
    if (n.nodeType === 1 && n.shadowRoot) return Array.from(n.shadowRoot.childNodes);
    if (typeof n.assignedNodes === 'function') {
      const assigned = n.assignedNodes();
      if (assigned.length > 0) return assigned;
    }
    return Array.from(n.childNodes);
  };
  const flatChildren = (n) =>
    flatChildNodes(n).filter((c) => c.nodeType === 1 && !SKIPPED.has(tagOf(c)));
  /** Parent in the normalised tree of a node known to be in it; null for the document. */
  const flatParent = (n) => {
    if (n.nodeType === 9) return null;
    if (n.assignedSlot) return n.assignedSlot;
    const p = n.parentNode;
    return p && p.nodeType === 11 ? p.host : p;
  };
  /**
   * True when the element has a layout box that DOMSnapshot reports. Content skipped by
   * content-visibility: hidden (a closed <details>, hidden=until-found) has none there, but
   * getClientRects() forces its layout, so checkVisibility() rules it out.
   */
  const hasBox = (n) =>
    n.nodeType === 9 ||
    (n.getClientRects().length > 0 &&
      (typeof n.checkVisibility !== 'function' || n.checkVisibility()));
  /** True when a text node is laid out, as DOMSnapshot sees it (outside skipped content). */
  const textRendered = (t, range) => {
    range.selectNodeContents(t);
    if (range.getClientRects().length === 0) return false;
    for (let n = flatParent(t); n && n.nodeType === 1; n = flatParent(n)) {
      if (n.getClientRects().length > 0) return hasBox(n);
    }
    return true;
  };
`;

/**
 * In-page rendered text of an element, as `buildSnapshot` computes `text` (Decision D2): its
 * direct text nodes, or every descendant text node when `deep`, in flat-tree order, counting
 * only text nodes that are rendered. Needs {@link FLAT_TREE_SOURCE} and `normaliseText`.
 */
const RENDERED_TEXT_SOURCE = String.raw`
  const renderedTextOf = (el, deep) => {
    const range = document.createRange();
    let out = '';
    const visit = (parent) => {
      for (const child of flatChildNodes(parent)) {
        if (child.nodeType === 3) {
          if (textRendered(child, range)) out += child.nodeValue;
        } else if (deep && child.nodeType === 1) {
          visit(child);
        }
      }
    };
    visit(el);
    return normaliseText(out);
  };
`;

/**
 * Evaluates a `css`, `xpath` or `testId` locator for a `find`, without a snapshot. Called with
 * `Runtime.callFunctionOn` on the scope node or the document, with arguments
 * `(kind, query, testIdAttribute, scoped)`; `testIdAttribute` is lower-case.
 *
 * Walks the whole normalised tree once (about 4 ms for 8,000 elements) to number its nodes in
 * document order, to count them (`searched`), and to collect `testId` matches (open shadow trees
 * included). `css` and `xpath` matches are then kept only if they are in the tree and strictly
 * below the scope, and sorted in tree order, exactly as the snapshot-based path did.
 *
 * Returns an object handle: `{ facts, cands, order }`. `facts` is a JSON string
 * `{ searched, scopeFound, cands: [{ d?, t, b, r, vis, ad, da }] }` with each candidate's tag,
 * bounds, layout box, visibility, `aria-disabled="true"` and `disabled` attribute; `cands` holds
 * the candidate elements (read by {@link FIND_CHAIN_SOURCE}).
 */
export const FIND_SOURCE = String.raw`function (kind, query, testIdAttribute, scoped) {
  ${FLAT_TREE_SOURCE}
  const ctx = this;
  const doc = ctx.nodeType === 9 ? ctx : ctx.ownerDocument;
  let found = [];
  if (kind === 'css') {
    found = Array.from(ctx.querySelectorAll(query));
  } else if (kind === 'xpath') {
    const result = doc.evaluate(query, ctx, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    for (let i = 0; i < result.snapshotLength; i++) found.push(result.snapshotItem(i));
  }
  const order = new Map();
  const EXIT = {};
  const stack = [doc];
  let next = 0;
  let scopeStart = -1;
  let scopeEnd = -1;
  while (stack.length > 0) {
    const n = stack.pop();
    if (n === EXIT) {
      scopeEnd = next - 1;
      continue;
    }
    if (kind === 'testId' && n.nodeType === 1 && query !== '' &&
        n.getAttribute(testIdAttribute) === query) {
      found.push(n);
    }
    if (scoped && n === ctx) {
      scopeStart = next;
      stack.push(EXIT);
    }
    order.set(n, next++);
    const kids = flatChildren(n);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  const cands = found
    .filter((n) => {
      const at = order.get(n);
      if (at === undefined) return false;
      return !scoped || (at > scopeStart && at <= scopeEnd);
    })
    .sort((a, b) => order.get(a) - order.get(b));
  const FORM = new Set(${JSON.stringify([...FORM_CONTROL_TAGS])});
  const facts = cands.map((n) => {
    if (n.nodeType === 9) return { d: 1 };
    const r = n.getBoundingClientRect();
    const box = hasBox(n);
    return {
      t: tagOf(n),
      b: box ? [r.x, r.y, r.width, r.height] : [0, 0, 0, 0],
      r: box,
      vis: box ? getComputedStyle(n).visibility : '',
      ad: n.getAttribute('aria-disabled') === 'true',
      da: FORM.has(tagOf(n)) && n.hasAttribute('disabled'),
    };
  });
  return {
    facts: JSON.stringify({ searched: next, scopeFound: !scoped || scopeStart >= 0, cands: facts }),
    cands,
    order,
  };
}`;

/** Attributes the node facts carry (`buildSnapshot` reads these and the test ID attribute). */
const FACT_ATTRIBUTES = [
  'role',
  'type',
  'href',
  'multiple',
  'size',
  'disabled',
  'aria-disabled',
  'placeholder',
  'aria-placeholder',
  'title',
];

/**
 * Collects what a `find` result needs about the selected candidates: each one plus its
 * ancestors in the normalised tree (the "chain", parents first). Called with
 * `Runtime.callFunctionOn` on the object {@link FIND_SOURCE} returned, with arguments
 * `(selected, testIdAttribute)`: indices into its candidates.
 *
 * Returns an array handle: the chain elements, then "suspects" (ancestors of candidates without
 * a layout box, up to the first ancestor with one), which the driver checks for closed shadow
 * roots. Non-index properties: `chain` (chain length) and `facts`, a JSON string
 * `{ nodes, matches }`: `matches` are the chain indices of the selected candidates, and `nodes`
 * has one entry per chain element: `{ d: 1, c, sw, sh }` for the document (child count, scroll
 * size), else `{ p, i, c, t, a, iv, ck, os, b, r, vis, sc }`: parent index in the chain, index
 * among the parent's children, child count, tag, attributes, input value (never a password's),
 * input checkedness, option selectedness, bounds, layout box, visibility and scrollability.
 */
export const FIND_CHAIN_SOURCE = String.raw`function (selected, testIdAttribute) {
  ${FLAT_TREE_SOURCE}
  const { cands, order } = this;
  const chain = new Set();
  for (const k of selected) {
    for (let n = cands[k]; n && !chain.has(n); n = flatParent(n)) chain.add(n);
  }
  const els = Array.from(chain).sort((a, b) => order.get(a) - order.get(b));
  const index = new Map(els.map((el, i) => [el, i]));
  const suspects = new Set();
  for (const c of cands) {
    if (hasBox(c)) continue;
    for (let n = flatParent(c); n && n.nodeType === 1 && !suspects.has(n); n = flatParent(n)) {
      suspects.add(n);
      if (hasBox(n)) break;
    }
  }
  const kids = new Map();
  const kidsOf = (n) => {
    let k = kids.get(n);
    if (k === undefined) {
      k = flatChildren(n);
      kids.set(n, k);
    }
    return k;
  };
  const SCROLLING = new Set(${JSON.stringify([...SCROLLING_OVERFLOW])});
  const ATTRS = ${JSON.stringify(FACT_ATTRIBUTES)}.concat([testIdAttribute.toLowerCase()]);
  const facts = els.map((el) => {
    if (el.nodeType === 9) {
      const scroller = el.scrollingElement || el.documentElement;
      return {
        d: 1,
        c: kidsOf(el).length,
        sw: scroller ? scroller.scrollWidth : 0,
        sh: scroller ? scroller.scrollHeight : 0,
      };
    }
    const parent = flatParent(el);
    const tag = tagOf(el);
    const a = [];
    for (const name of ATTRS) {
      const value = el.getAttribute(name);
      if (value !== null) a.push([name, value]);
    }
    const type = (el.getAttribute('type') || '').toLowerCase();
    const box = hasBox(el);
    const cs = box ? getComputedStyle(el) : null;
    const r = el.getBoundingClientRect();
    return {
      p: index.get(parent),
      i: kidsOf(parent).indexOf(el),
      c: kidsOf(el).length,
      t: tag,
      a,
      iv: (tag === 'textarea' || (tag === 'input' && type !== 'password')) ? String(el.value) : '',
      ck: tag === 'input' && el.checked === true,
      os: tag === 'option' && el.selected === true,
      b: box ? [r.x, r.y, r.width, r.height] : [0, 0, 0, 0],
      r: box,
      vis: cs ? cs.visibility : '',
      sc: cs !== null &&
        ((SCROLLING.has(cs.overflowX) && el.scrollWidth > el.clientWidth) ||
         (SCROLLING.has(cs.overflowY) && el.scrollHeight > el.clientHeight)),
    };
  });
  const out = els.concat(Array.from(suspects).filter((n) => !chain.has(n)));
  out.chain = els.length;
  out.facts = JSON.stringify({ nodes: facts, matches: selected.map((k) => index.get(cands[k])) });
  return out;
}`;

/**
 * Rendered text of chain elements once their roles are known. Called with
 * `Runtime.callFunctionOn` on the array {@link FIND_CHAIN_SOURCE} returned, with one flag per
 * chain element: `-1` no text, `0` direct text, `1` whole subtree. Returns `(string | null)[]`.
 */
export const FIND_TEXT_SOURCE = String.raw`function (flags) {
  ${NORMALISE_TEXT_SOURCE}
  ${FLAT_TREE_SOURCE}
  ${RENDERED_TEXT_SOURCE}
  return flags.map((flag, i) => (flag < 0 ? null : renderedTextOf(this[i], flag === 1)));
}`;

/**
 * Settle (protocol.md §9.1 on the web): resolves once the DOM has had no mutations for
 * `quietMs`, or after `maxWaitMs` with `settled: false`. `animating` reports running CSS or
 * Web Animations, which do not block settling (an endless spinner would never settle).
 *
 * Called as `(${IDLE_SOURCE})(quietMs, maxWaitMs)` with `awaitPromise: true`.
 */
export const IDLE_SOURCE = String.raw`function (quietMs, maxWaitMs) {
  return new Promise((resolve) => {
    const start = performance.now();
    let last = start;
    const observer = new MutationObserver(() => { last = performance.now(); });
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    const animating = () => {
      try {
        return document.getAnimations().some((a) => a.playState === 'running');
      } catch (e) {
        return false;
      }
    };
    const check = () => {
      const now = performance.now();
      if (now - last >= quietMs || now - start >= maxWaitMs) {
        observer.disconnect();
        resolve({ settled: now - last >= quietMs, waitedMs: Math.round(now - start), animating: animating() });
        return;
      }
      setTimeout(check, Math.max(1, Math.min(16, quietMs - (now - last), maxWaitMs - (now - start))));
    };
    setTimeout(check, Math.max(0, Math.min(quietMs, maxWaitMs)));
  });
}`;

/**
 * Inspects an element just before an action, in one round trip (protocol.md §9.2 on the web).
 * Called with `Runtime.callFunctionOn` on the element the action is checked against (after
 * retargeting), with arguments: the originally matched element, and options
 * `{ offset, stableMs, testIdAttribute, deepText }`.
 *
 * Returns facts, not a verdict; the host applies the requested checks in the protocol's
 * precedence order. The original element's tag, test ID and text come back for the staleness
 * fingerprint (§7.2), computed with the same rules as the snapshot (flat-tree text, as
 * {@link FIND_TEXT_SOURCE}).
 */
export const INSPECT_SOURCE = String.raw`async function (original, opts) {
  ${NORMALISE_TEXT_SOURCE}
  ${FLAT_TREE_SOURCE}
  ${RENDERED_TEXT_SOURCE}
  const target = this;
  if (!target.isConnected || !original.isConnected) return { connected: false };
  const root = document.documentElement;
  const vw = root.clientWidth || window.innerWidth;
  const vh = root.clientHeight || window.innerHeight;
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
  const parentOf = (n) => n.parentElement || (n.parentNode && n.parentNode.host) || null;
  const contains = (outer, inner) => {
    for (let n = inner; n; n = parentOf(n)) if (n === outer) return true;
    return false;
  };
  const rect = rectOf(target);
  const orig = rectOf(original);
  let point;
  if (opts.offset) {
    point = { x: orig.x + opts.offset.x, y: orig.y + opts.offset.y };
  } else {
    const l = Math.max(orig.x, 0), t = Math.max(orig.y, 0);
    const r = Math.min(orig.x + orig.width, vw), b = Math.min(orig.y + orig.height, vh);
    point = r > l && b > t
      ? { x: (l + r) / 2, y: (t + b) / 2 }
      : { x: orig.x + orig.width / 2, y: orig.y + orig.height / 2 };
  }

  const visible = typeof target.checkVisibility === 'function'
    ? target.checkVisibility({ visibilityProperty: true })
    : rect.width > 0 || rect.height > 0;
  const zeroSize = rect.width === 0 || rect.height === 0;

  let offScreen = point.x < 0 || point.y < 0 || point.x >= vw || point.y >= vh;
  if (!offScreen) {
    for (let n = parentOf(target); n && n !== root && n !== document.body; n = parentOf(n)) {
      const cs = getComputedStyle(n);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const c = n.getBoundingClientRect();
      if (point.x < c.left || point.x >= c.right || point.y < c.top || point.y >= c.bottom) {
        offScreen = true;
        break;
      }
    }
  }

  let disabled = false;
  for (let n = target; n; n = parentOf(n)) {
    if ((typeof n.matches === 'function' && n.matches(':disabled')) ||
        (n.getAttribute && n.getAttribute('aria-disabled') === 'true')) {
      disabled = true;
      break;
    }
  }

  let hit = document.elementFromPoint(point.x, point.y);
  while (hit && hit.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(point.x, point.y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  const obscured = !hit || !(contains(target, hit) || contains(hit, target));
  let obscuredBy = null;
  if (obscured && hit) {
    const id = hit.id ? '#' + hit.id : '';
    const cls = typeof hit.className === 'string' && hit.className.trim()
      ? '.' + hit.className.trim().split(/\s+/).join('.') : '';
    obscuredBy = hit.localName + id + cls;
  }

  let stable = true;
  if (opts.stableMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, opts.stableMs));
    const after = rectOf(target);
    stable = after.x === rect.x && after.y === rect.y &&
      after.width === rect.width && after.height === rect.height;
  }

  const tag = tagOf(original);
  const formField = tag === 'input' || tag === 'textarea' || tag === 'select';
  const testId = original.getAttribute(opts.testIdAttribute);
  const roleAttrs = [];
  for (const name of ['role', 'type', 'href', 'multiple', 'size']) {
    const value = original.getAttribute(name);
    if (value !== null) roleAttrs.push([name, value]);
  }

  return {
    connected: true,
    rect, point, visible, zeroSize, offScreen, disabled, obscured, obscuredBy, stable,
    fingerprint: {
      nativeType: tag,
      testId: testId === null || testId === '' ? null : testId,
      text: formField ? null : renderedTextOf(original, opts.deepText),
      roleAttrs,
    },
  };
}`;

/**
 * Prepares the focused editable for typing. `mode` is `replace` (select everything, so the
 * next key replaces it) or `append` (caret to the end). Called on the element with
 * `Runtime.callFunctionOn`, or on `document` for typing into the focused element.
 *
 * Returns `status`: `ok`; `readonly` (a text field that is disabled or read-only, which may
 * change); or `not-editable` (not a text field at all, for example a checkbox or a button).
 * `what` describes the element for error messages.
 */
export const PREPARE_TYPING_SOURCE = String.raw`function (mode) {
  const TEXT_TYPES = ['text', 'search', 'email', 'url', 'tel', 'password', 'number',
    'date', 'datetime-local', 'month', 'time', 'week'];
  let el = this;
  if (el === document || el === undefined || el === null) {
    el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  }
  if (!el || el === document.body) return { status: 'not-editable', selected: false, what: null };
  // el.type is normalised: a missing or unknown type attribute (type=foo) reads as 'text'.
  const type = el.localName === 'input' ? String(el.type).toLowerCase() : '';
  const what = el.localName + (type && type !== 'text' ? '[type=' + type + ']' : '');
  const isField = el.localName === 'textarea' ||
    (el.localName === 'input' && TEXT_TYPES.includes(type));
  if (isField) {
    if (el.disabled || el.readOnly) return { status: 'readonly', selected: false, what };
    if (el.getRootNode().activeElement !== el) el.focus();
    const length = String(el.value).length;
    if (mode === 'replace') {
      try { el.select(); } catch (e) { document.execCommand('selectAll'); }
      return { status: 'ok', selected: length > 0, what };
    }
    try { el.setSelectionRange(length, length); } catch (e) { /* email/number have no caret API */ }
    return { status: 'ok', selected: false, what };
  }
  if (el.isContentEditable) {
    const selection = el.ownerDocument.getSelection();
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    if (mode !== 'replace') range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    return { status: 'ok', selected: mode === 'replace' && (el.textContent || '').length > 0, what };
  }
  return { status: 'not-editable', selected: false, what };
}`;

/** Viewport facts for snapshots and session info. */
export const VIEWPORT_SOURCE = String.raw`({
  width: window.innerWidth,
  height: window.innerHeight,
  scale: window.devicePixelRatio,
})`;
