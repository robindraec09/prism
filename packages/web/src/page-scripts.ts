/**
 * JavaScript that runs inside the page. Kept as source strings (not functions turned into
 * strings) so no build tool can rewrite them into something that needs helpers the page lacks.
 */
import { NORMALISE_TEXT_SOURCE } from './text.js';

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
 * fingerprint (§7.2), computed with the same rules as the snapshot.
 */
export const INSPECT_SOURCE = String.raw`async function (original, opts) {
  ${NORMALISE_TEXT_SOURCE}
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

  const rendered = (textNode) => {
    const range = document.createRange();
    range.selectNodeContents(textNode);
    return range.getClientRects().length > 0;
  };
  let text = '';
  const visit = (parent) => {
    const kids = [...parent.childNodes];
    if (opts.deepText && parent.shadowRoot) kids.push(...parent.shadowRoot.childNodes);
    for (const child of kids) {
      if (child.nodeType === 3) {
        if (rendered(child)) text += child.nodeValue;
      } else if (opts.deepText && (child.nodeType === 1 || child.nodeType === 11)) {
        visit(child);
      }
    }
  };
  const tag = original.localName;
  const formField = tag === 'input' || tag === 'textarea' || tag === 'select';
  if (!formField) visit(original);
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
      text: formField ? null : normaliseText(text),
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
