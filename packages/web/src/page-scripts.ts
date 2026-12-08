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
   * checkVisibility({ contentVisibilityAuto: true }): false without a box (display: none or
   * contents, or inside display: none) and for content that content-visibility skips (hidden: a
   * closed <details>, hidden=until-found; auto: an off-screen section), which DOMSnapshot gives
   * no layout. It is always asked first: reading the computed style or the client rects of
   * skipped content makes Chrome lay it out, and a later tree() would then see that layout.
   */
  const shown = (n) =>
    typeof n.checkVisibility !== 'function' || n.checkVisibility({ contentVisibilityAuto: true });
  /** True when the element has a layout box that DOMSnapshot reports. */
  const hasBox = (n) => n.nodeType === 9 || (shown(n) && n.getClientRects().length > 0);
  /**
   * Bounds as DOMSnapshot reports them: the enclosing rectangle in layout units (1/64 px), so
   * transformed and SVG elements get the same numbers on both paths. Zeros without a box.
   */
  const boundsOf = (n) => {
    if (!hasBox(n)) return [0, 0, 0, 0];
    const r = n.getBoundingClientRect();
    const x = Math.floor(r.left * 64 + 1e-3) / 64;
    const y = Math.floor(r.top * 64 + 1e-3) / 64;
    return [x, y, Math.ceil(r.right * 64 - 1e-3) / 64 - x, Math.ceil(r.bottom * 64 - 1e-3) / 64 - y];
  };
  /**
   * Whether the page changed structurally since the find walk: a DOM or open shadow tree
   * mutation (child list, slot assignment) seen by the walk's observer.
   */
  const changedSince = (found) => {
    if (found.watch.changed) return true;
    if (found.observer.takeRecords().length > 0) found.watch.changed = true;
    return found.watch.changed;
  };
  /**
   * Whether the unskipped box n skips the part of its content that child (its flat child on
   * the way to a text node) belongs to. Reads only n's style and geometry, and shown() of its
   * children, none of which lays out skipped content.
   */
  const skipsContent = (n, child) => {
    // A closed <details> puts all but its summary in a user-agent slot that
    // content-visibility: hidden skips.
    if (tagOf(n) === 'details' && !n.open) {
      const kids = flatChildren(n);
      const summary = kids.find((c) => tagOf(c) === 'summary');
      // Shown anyway (::details-content styled visible, a closing transition) when a child
      // other than the summary is shown; tree() asks the same of the first laid-out one.
      if (kids.some((c) => c !== summary && shown(c))) return false;
      return child !== summary;
    }
    const cv = getComputedStyle(n).contentVisibility;
    if (cv === 'hidden') return true;
    if (cv !== 'auto') return false;
    // content-visibility: auto skips everything or nothing; a shown child proves it renders.
    // (checkVisibility() without contentVisibilityAuto would force the layout, so it is not
    // used to tell skipped children from display: contents or none ones.)
    if (flatChildren(n).some(shown)) return false;
    // No shown child: Chrome skips the content when the box is far from the viewport (it renders
    // it within about half a viewport of the visible area). n is not skipped, so it can be
    // measured.
    const r = n.getBoundingClientRect();
    const mx = innerWidth / 2;
    const my = innerHeight / 2;
    return r.right < -mx || r.bottom < -my || r.left > innerWidth + mx || r.top > innerHeight + my;
  };
  /** True when a text node is laid out, as DOMSnapshot sees it (outside skipped content). */
  const textRendered = (t, range) => {
    // Up to the nearest ancestor with an unskipped box, without reading any style on the way.
    const boxless = [];
    let n = flatParent(t);
    for (; n && n.nodeType === 1 && !shown(n); n = flatParent(n)) boxless.push(n);
    // Measuring skipped text would make Chrome lay it out, so ask n (unskipped) first. Content
    // can only be skipped by a box, and n is the nearest shown one, so if n does not skip it,
    // the boxless ancestors below n are not skipped either and their style is safe to read.
    if (n && n.nodeType === 1 && skipsContent(n, boxless.length > 0 ? boxless[boxless.length - 1] : t)) {
      return false;
    }
    // Boxless ancestors in shown content are display: contents (text renders) or none.
    if (boxless.some((b) => getComputedStyle(b).display !== 'contents')) return false;
    range.selectNodeContents(t);
    return range.getClientRects().length > 0;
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
 * A `MutationObserver` on the document and every open shadow root the walk meets records
 * structural changes (child lists, `slot` attributes) from then on, so the later scripts can tell
 * that the page changed between round trips; the driver then starts over. The driver
 * disconnects it when the find ends.
 *
 * Returns an object handle: `{ facts, cands, order, watch, observer }`. `facts` is a JSON string
 * `{ searched, scopeFound, cands: [{ d?, t, b, r, vis, ad, da, en }] }` with each candidate's
 * tag, bounds, layout box, visibility, `aria-disabled="true"`, `disabled` attribute and `en`:
 * `1` when it is certainly enabled (neither it nor an ancestor matches `:disabled`, has an
 * `aria-disabled` attribute or is a custom element, whose `ElementInternals` ARIA page script
 * cannot read), `0` when certainly not (`aria-disabled="true"` on itself), else
 * `null` (the driver asks the accessibility tree). `cands` holds the candidate elements (read by
 * {@link FIND_CHAIN_SOURCE}).
 */
export const FIND_SOURCE = String.raw`function (kind, query, testIdAttribute, scoped) {
  ${FLAT_TREE_SOURCE}
  const ctx = this;
  const doc = ctx.nodeType === 9 ? ctx : ctx.ownerDocument;
  const watch = { changed: false };
  const observer = new MutationObserver(() => {
    watch.changed = true;
    observer.disconnect();
  });
  const observe = (root) =>
    observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['slot'] });
  observe(doc);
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
    if (n.nodeType === 1 && n.shadowRoot) observe(n.shadowRoot);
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
  const enabledOf = (n) => {
    if (n.getAttribute('aria-disabled') === 'true') return 0;
    for (let a = n; a && a.nodeType === 1; a = flatParent(a)) {
      if (a.hasAttribute('aria-disabled') || a.matches(':disabled')) return null;
      // A custom element may set ariaDisabled through ElementInternals, which page script
      // cannot read: the accessibility tree decides.
      if (tagOf(a).includes('-')) return null;
    }
    return 1;
  };
  const facts = cands.map((n) => {
    if (n.nodeType === 9) return { d: 1 };
    const box = hasBox(n);
    return {
      t: tagOf(n),
      b: boundsOf(n),
      r: box,
      vis: box ? getComputedStyle(n).visibility : '',
      ad: n.getAttribute('aria-disabled') === 'true',
      da: FORM.has(tagOf(n)) && n.hasAttribute('disabled'),
      en: enabledOf(n),
    };
  });
  return {
    facts: JSON.stringify({ searched: next, scopeFound: !scoped || scopeStart >= 0, cands: facts }),
    cands,
    order,
    watch,
    observer,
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
 * roots. If the page changed structurally since the walk (a mutation, a candidate detached or
 * moved), it returns an empty array with `changed: true` instead, and the driver starts over.
 * Non-index properties: `changed`, `found` (the find object), `chain` (chain length) and
 * `facts`, a JSON string
 * `{ nodes, matches }`: `matches` are the chain indices of the selected candidates, and `nodes`
 * has one entry per chain element: `{ d: 1, c, sw, sh }` for the document (child count, scroll
 * size), else `{ p, i, c, t, a, iv, ck, os, b, r, vis, sc }`: parent index in the chain, index
 * among the parent's children, child count, tag, attributes, input value (never a password's),
 * input checkedness, option selectedness, bounds, layout box, visibility and scrollability.
 */
export const FIND_CHAIN_SOURCE = String.raw`function (selected, testIdAttribute) {
  ${FLAT_TREE_SOURCE}
  const { cands, order } = this;
  const changed = () => {
    const out = [];
    out.changed = true;
    return out;
  };
  if (changedSince(this)) return changed();
  const chain = new Set();
  for (const k of selected) {
    let n = cands[k];
    if (!n || !n.isConnected) return changed();
    for (; n && !chain.has(n); n = flatParent(n)) {
      // Every chain element was numbered by the walk; one that was not moved in since.
      if (!order.has(n)) return changed();
      chain.add(n);
    }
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
    if (!parent) return null;
    const siblings = kidsOf(parent);
    const i = siblings.indexOf(el);
    if (i < 0) return null;
    return {
      p: index.get(parent),
      i,
      c: kidsOf(el).length,
      t: tag,
      a,
      iv: (tag === 'textarea' || (tag === 'input' && type !== 'password')) ? String(el.value) : '',
      ck: tag === 'input' && el.checked === true,
      os: tag === 'option' && el.selected === true,
      b: boundsOf(el),
      r: box,
      vis: cs ? cs.visibility : '',
      sc: cs !== null &&
        ((SCROLLING.has(cs.overflowX) && el.scrollWidth > el.clientWidth) ||
         (SCROLLING.has(cs.overflowY) && el.scrollHeight > el.clientHeight)),
    };
  });
  if (facts.includes(null) || changedSince(this)) return changed();
  const out = els.concat(Array.from(suspects).filter((n) => !chain.has(n)));
  out.changed = false;
  out.found = this;
  out.chain = els.length;
  out.facts = JSON.stringify({ nodes: facts, matches: selected.map((k) => index.get(cands[k])) });
  return out;
}`;

/**
 * Rendered text of chain elements once their roles are known. Called with
 * `Runtime.callFunctionOn` on the array {@link FIND_CHAIN_SOURCE} returned, with one flag per
 * chain element: `-1` no text, `0` direct text, `1` whole subtree. Returns `(string | null)[]`,
 * or `null` when the page changed structurally since the walk.
 */
export const FIND_TEXT_SOURCE = String.raw`function (flags) {
  ${NORMALISE_TEXT_SOURCE}
  ${FLAT_TREE_SOURCE}
  ${RENDERED_TEXT_SOURCE}
  if (changedSince(this.found)) return null;
  return flags.map((flag, i) => (flag < 0 ? null : renderedTextOf(this[i], flag === 1)));
}`;

/** Stops the find's mutation observer. Called on the object {@link FIND_SOURCE} returned. */
export const FIND_DONE_SOURCE = 'function () { this.observer.disconnect(); }';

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
 * Defines `hitAt(doc, x, y)`, the topmost element at a viewport point of `doc` through open
 * shadow roots, and `remoteFrameFrom(hit, x, y)`: the frame owner (`iframe`, `frame`,
 * `object`) at the point whose document page script cannot read (cross-origin), else `null`.
 * `hit` is `hitAt(document, x, y)`; same-origin frames on the way are entered, with the point
 * moved into each frame's content box (a CSS transform on a frame owner is not followed).
 *
 * A cross-origin frame may be out of process (P0-27a): the browser routes input to it only
 * once its compositor has submitted hit-test data, and until then a press over it reaches the
 * document that holds the owner, on the owner.
 */
const REMOTE_FRAME_SOURCE = String.raw`
  const hitAt = (doc, x, y) => {
    let hit = doc.elementFromPoint(x, y);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const remoteFrameFrom = (hit, x, y) => {
    for (let depth = 0; hit && hit.contentWindow && depth < 16; depth++) {
      let inner = null;
      try {
        inner = hit.contentDocument;
      } catch (e) {
        inner = null;
      }
      if (!inner) return hit;
      const r = hit.getBoundingClientRect();
      const cs = getComputedStyle(hit);
      x -= r.left + hit.clientLeft + (parseFloat(cs.paddingLeft) || 0);
      y -= r.top + hit.clientTop + (parseFloat(cs.paddingTop) || 0);
      hit = hitAt(inner, x, y);
    }
    return null;
  };
`;

/**
 * Input readiness of the frame under a point (protocol.md §7.1, P0-27a), first half. Run in the
 * isolated world as `(${INPUT_PROBE_ARM_SOURCE})(x, y)`. Answers `false` when no cross-origin
 * frame is under the point (nothing to wait for). Otherwise it arms a capturing `mousemove`
 * listener on the window of the document that holds the frame owner and answers `true`; the
 * driver then moves the mouse to the point and reads {@link INPUT_PROBE_READ_EXPRESSION}. A
 * trusted move that reaches that document went to the frame owner, not into the frame: the
 * frame does not take input yet.
 *
 * Readiness is the absence of an event, so the driver makes sure the move is a real movement
 * (it steps off the point first when the pointer is already there), and runs this only in its
 * isolated world. A page capture-phase `mousemove` listener on that window, added earlier and
 * calling `stopImmediatePropagation()`, hides the move from this listener and reads as ready.
 */
export const INPUT_PROBE_ARM_SOURCE = String.raw`function (x, y) {
  ${REMOTE_FRAME_SOURCE}
  const old = globalThis.__prismInputProbe;
  if (old) old.win.removeEventListener('mousemove', old.listener, true);
  globalThis.__prismInputProbe = undefined;
  const owner = remoteFrameFrom(hitAt(document, x, y), x, y);
  const win = owner && owner.ownerDocument.defaultView;
  if (!win) return false;
  const probe = { win, landed: false, listener: (e) => { if (e.isTrusted) probe.landed = true; } };
  globalThis.__prismInputProbe = probe;
  win.addEventListener('mousemove', probe.listener, true);
  return true;
}`;

/**
 * Second half of the input-readiness probe: whether the move reached the document holding the
 * frame owner (the frame does not take input yet). Removes the listener either way.
 */
export const INPUT_PROBE_READ_EXPRESSION = String.raw`(() => {
  const probe = globalThis.__prismInputProbe;
  globalThis.__prismInputProbe = undefined;
  if (!probe) return false;
  probe.win.removeEventListener('mousemove', probe.listener, true);
  return probe.landed;
})()`;

/**
 * Resolves after two animation frames, or after 50 ms when rAF does not run (a hidden page).
 * Used between input-readiness probes.
 */
export const NEXT_FRAMES_EXPRESSION = String.raw`new Promise((resolve) => {
  const timer = setTimeout(resolve, 50);
  requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
})`;

/**
 * Defines `textFieldOf(el)`: what protocol.md §7.4 calls a text field on the web. Returns
 * `null` for anything else (a checkbox, a button, a text node), else `{ readOnly }`, where
 * read-only means the `readonly` attribute or `aria-readonly="true"`. Text fields are `input`s
 * of a text type (a missing or unknown `type` reads as `text`), `textarea` and contenteditable
 * elements, including a contenteditable `body` (`designMode`).
 */
const TEXT_FIELD_SOURCE = String.raw`
  const TEXT_INPUT_TYPES = ['text', 'search', 'email', 'url', 'tel', 'password', 'number',
    'date', 'datetime-local', 'month', 'time', 'week'];
  const textFieldOf = (el) => {
    if (!el || el.nodeType !== 1) return null;
    const tag = el.localName;
    const ariaReadOnly = el.getAttribute('aria-readonly') === 'true';
    if (tag === 'textarea' ||
        (tag === 'input' && TEXT_INPUT_TYPES.includes(String(el.type).toLowerCase()))) {
      return { readOnly: el.readOnly === true || ariaReadOnly };
    }
    if (el.isContentEditable) return { readOnly: ariaReadOnly };
    return null;
  };`;

/**
 * Defines `focusedElement()`: the element typing without a target goes to (protocol.md §7.4,
 * web). Starts at the top document's `activeElement`, follows open shadow roots, and
 * continues into same-origin `iframe`/`frame` documents. Returns `{ el }` with the final
 * element, `{ el: null }` when nothing has focus (no active element, or a `body` or root
 * element that is not contenteditable), or `{ crossOrigin: true }` when focus is inside a
 * frame whose document page script cannot read.
 */
const FOCUSED_ELEMENT_SOURCE = String.raw`
  const focusedElement = () => {
    let doc = document;
    let el = doc.activeElement;
    for (;;) {
      while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
      if (!el || (el.localName !== 'iframe' && el.localName !== 'frame')) break;
      let inner = null;
      try { inner = el.contentDocument; } catch (e) { inner = null; }
      if (!inner) return { crossOrigin: true };
      doc = inner;
      el = doc.activeElement;
    }
    if (!el) return { el: null };
    if ((el === doc.body || el === doc.documentElement) && !el.isContentEditable) {
      return { el: null };
    }
    return { el };
  };`;

/**
 * The focused element as an object (for `details.found` when it is not a text field), or
 * `null` when nothing that page script can reach has focus. Evaluated with
 * `Runtime.evaluate`.
 */
export const FOCUSED_ELEMENT_EXPRESSION = String.raw`(() => {
  ${FOCUSED_ELEMENT_SOURCE}
  const focused = focusedElement();
  return focused.el || null;
})()`;

/**
 * Inspects an element just before an action, in one round trip (protocol.md §9.2 on the web).
 * Called with `Runtime.callFunctionOn` on the element the action is checked against (after
 * retargeting), with arguments: the originally matched element, and options
 * `{ offset, stableMs, testIdAttribute, deepText, typing }`. With `typing`, the result also
 * has `textField` (see `textFieldOf`), and a target that is not a text field skips the
 * stability sample: it fails before that check (protocol.md §9.2).
 *
 * Returns facts, not a verdict; the host applies the requested checks in the protocol's
 * precedence order. The original element's tag, test ID and text come back for the staleness
 * fingerprint (§7.2), computed with the same rules as the snapshot (flat-tree text, as
 * {@link FIND_TEXT_SOURCE}).
 * `remoteFrame` says that a cross-origin frame is at the click point (directly, or inside
 * same-origin frames), whose input readiness the driver then waits for (see
 * {@link INPUT_PROBE_ARM_SOURCE}).
 */
export const INSPECT_SOURCE = String.raw`async function (original, opts) {
  ${NORMALISE_TEXT_SOURCE}
  ${FLAT_TREE_SOURCE}
  ${RENDERED_TEXT_SOURCE}
  ${TEXT_FIELD_SOURCE}
  ${REMOTE_FRAME_SOURCE}
  const target = this;
  if (!target.isConnected || !original.isConnected) return { connected: false };
  const textField = opts.typing ? textFieldOf(target) : undefined;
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

  // A disabled fieldset is skipped as an ancestor: its form controls match :disabled
  // themselves, except those in its first legend, which stay enabled.
  let disabled = false;
  for (let n = target; n; n = parentOf(n)) {
    if ((typeof n.matches === 'function' && n.matches(':disabled') &&
         (n === target || n.localName !== 'fieldset')) ||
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
  if (opts.stableMs > 0 && textField !== null) {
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
    remoteFrame: remoteFrameFrom(hit, point.x, point.y) !== null,
    ...(opts.typing ? { textField } : {}),
    fingerprint: {
      nativeType: tag,
      testId: testId === null || testId === '' ? null : testId,
      text: formField ? null : renderedTextOf(original, opts.deepText),
      roleAttrs,
    },
  };
}`;

/**
 * Prepares a text field for typing (protocol.md §7.4). `mode` is `replace` (select everything,
 * so the next key replaces it) or `append` (caret to the end). Called on the element with
 * `Runtime.callFunctionOn`, or on `document` to type into the focused element, found by
 * `focusedElement()`.
 *
 * Returns `status`:
 * - `ok`, with `selected` (whether a selection will be replaced by the next key);
 * - `disabled`: a text field that is disabled, or read-only (`readOnly: true`); may change;
 * - `not-editable`: not a text field at all, for example a checkbox or a button;
 * - `nothing-focused`: no target, and nothing has focus;
 * - `cross-origin-frame`: no target, and focus is inside a frame page script cannot read.
 *
 * `what` describes the element for error messages.
 */
export const PREPARE_TYPING_SOURCE = String.raw`function (mode) {
  ${TEXT_FIELD_SOURCE}
  ${FOCUSED_ELEMENT_SOURCE}
  let el = this;
  if (el === document || el === undefined || el === null) {
    const focused = focusedElement();
    if (focused.crossOrigin) return { status: 'cross-origin-frame', selected: false, what: 'iframe' };
    if (!focused.el) return { status: 'nothing-focused', selected: false, what: null };
    el = focused.el;
  }
  // el.type is normalised: a missing or unknown type attribute (type=foo) reads as 'text'.
  const type = el.localName === 'input' ? String(el.type).toLowerCase() : '';
  const what = (el.localName || el.nodeName) + (type && type !== 'text' ? '[type=' + type + ']' : '');
  const field = textFieldOf(el);
  if (!field) return { status: 'not-editable', selected: false, what };
  const parentOf = (n) => n.parentElement || (n.parentNode && n.parentNode.host) || null;
  // As in INSPECT_SOURCE: a disabled fieldset ancestor counts through :disabled on the field
  // itself, which respects the first-legend exception.
  for (let n = el; n; n = parentOf(n)) {
    if ((n.matches(':disabled') && (n === el || n.localName !== 'fieldset')) ||
        n.getAttribute('aria-disabled') === 'true') {
      return { status: 'disabled', readOnly: false, selected: false, what };
    }
  }
  if (field.readOnly) return { status: 'disabled', readOnly: true, selected: false, what };
  const doc = el.ownerDocument;
  // Key events reach the field only while its window has focus too; a page (or frame) that
  // never had focus would type nothing and report success.
  if (!doc.hasFocus() && doc.defaultView) doc.defaultView.focus();
  if (el.localName === 'input' || el.localName === 'textarea') {
    if (el.getRootNode().activeElement !== el) el.focus();
    const length = String(el.value).length;
    if (mode === 'replace') {
      try { el.select(); } catch (e) { doc.execCommand('selectAll'); }
      return { status: 'ok', selected: length > 0, what };
    }
    try { el.setSelectionRange(length, length); } catch (e) { /* email/number have no caret API */ }
    return { status: 'ok', selected: false, what };
  }
  // The editing host (a contenteditable element, or the body in designMode) is focused
  // even when it is already the active element: a body is active without having focus.
  el.focus({ preventScroll: true });
  const selection = doc.getSelection();
  const range = doc.createRange();
  range.selectNodeContents(el);
  if (mode !== 'replace') range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
  return { status: 'ok', selected: mode === 'replace' && (el.textContent || '').length > 0, what };
}`;

/**
 * Facts `tree()` reads in the page for a capture without DOM rects (P0-06c). Called with
 * `Runtime.callFunctionOn` in the driver's isolated world (so page script that redefines
 * built-ins changes nothing), with arguments `(kinds, ...elements)`; the elements come from
 * `DOM.resolveNode`, which reaches closed shadow trees too. One answer per element:
 *
 * - kind `0`, a scroll candidate: `[scrollWidth, clientWidth, scrollHeight, clientHeight]`, or
 *   `null` inside content that `content-visibility: hidden` skips, which has no box in the
 *   snapshot. Content `content-visibility: auto` skips is measured, like the DOM rects of the
 *   capture did, so `scrollable` agrees with the box the snapshot reports for it;
 * - kind `1`, the first laid-out child of a closed `<details>`: whether it is shown
 *   (`checkVisibility({ contentVisibilityAuto: true })`), which is true when the details
 *   content is not skipped after all (`::details-content` styled visible, a closing transition).
 */
export const SNAPSHOT_FACTS_SOURCE = String.raw`function (kinds, ...els) {
  const out = [];
  for (let i = 0; i < els.length; i++) {
    const el = els[i];
    const canCheck = typeof el.checkVisibility === 'function';
    if (kinds[i] === 1) {
      out.push(canCheck ? el.checkVisibility({ contentVisibilityAuto: true }) : false);
    } else if (canCheck && !el.checkVisibility()) {
      out.push(null);
    } else {
      out.push([el.scrollWidth, el.clientWidth, el.scrollHeight, el.clientHeight]);
    }
  }
  return out;
}`;

/** Viewport facts for snapshots and session info. */
export const VIEWPORT_SOURCE = String.raw`({
  width: window.innerWidth,
  height: window.innerHeight,
  scale: window.devicePixelRatio,
})`;
