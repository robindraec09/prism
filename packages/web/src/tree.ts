import type {
  Checked,
  ContextId,
  Idle,
  KnownRole,
  NodeFingerprint,
  Rect,
  ScreenInfo,
  UiNode,
  UiSnapshot,
} from '@prismtest/core';

import { normaliseText } from './text.js';

// ---------------------------------------------------------------------------
// CDP shapes (only the fields this module reads)
// ---------------------------------------------------------------------------

/** `DOMSnapshot.RareStringData` / `RareIntegerData`. */
interface RareData<T> {
  readonly index: readonly number[];
  readonly value: readonly T[];
}

/** `DOMSnapshot.NodeTreeSnapshot`. */
export interface CdpNodeTree {
  readonly parentIndex?: readonly number[];
  readonly nodeType?: readonly number[];
  readonly shadowRootType?: RareData<number>;
  readonly nodeName?: readonly number[];
  readonly nodeValue?: readonly number[];
  readonly backendNodeId?: readonly number[];
  readonly attributes?: readonly (readonly number[])[];
  readonly inputValue?: RareData<number>;
  readonly inputChecked?: { readonly index: readonly number[] };
  readonly optionSelected?: { readonly index: readonly number[] };
  readonly pseudoType?: RareData<number>;
}

/**
 * `DOMSnapshot.LayoutTreeSnapshot`, captured with {@link SNAPSHOT_STYLES}. `scrollRects` and
 * `clientRects` are there only when the capture asked for DOM rects (recorded fixtures); the
 * driver does not, and passes {@link BuildSnapshotInput.scrollSizes} instead.
 */
export interface CdpLayoutTree {
  readonly nodeIndex: readonly number[];
  readonly styles: readonly (readonly number[])[];
  readonly bounds: readonly (readonly number[])[];
  readonly scrollRects?: readonly (readonly number[])[];
  readonly clientRects?: readonly (readonly number[])[];
}

/** `DOMSnapshot.DocumentSnapshot`. */
export interface CdpDocumentSnapshot {
  readonly frameId: number;
  readonly nodes: CdpNodeTree;
  readonly layout: CdpLayoutTree;
  readonly scrollOffsetX?: number;
  readonly scrollOffsetY?: number;
  readonly contentWidth?: number;
  readonly contentHeight?: number;
}

/** Result of `DOMSnapshot.captureSnapshot`. */
export interface CdpCaptureSnapshot {
  readonly documents: readonly CdpDocumentSnapshot[];
  readonly strings: readonly string[];
}

/** `Accessibility.AXValue`. */
interface AxValue {
  readonly type?: string;
  readonly value?: unknown;
}

/** `Accessibility.AXNode`. */
export interface CdpAxNode {
  readonly nodeId: string;
  readonly ignored: boolean;
  readonly role?: AxValue;
  readonly name?: AxValue;
  readonly value?: AxValue;
  readonly properties?: readonly { readonly name: string; readonly value: AxValue }[];
  readonly backendDOMNodeId?: number;
}

/**
 * Computed styles requested from `DOMSnapshot.captureSnapshot`, in this order; the layout's
 * `styles` arrays follow it. A capture without the last one (an older recording) reads as
 * `content-visibility: visible`.
 */
export const SNAPSHOT_STYLES = [
  'visibility',
  'overflow-x',
  'overflow-y',
  'content-visibility',
] as const;

// ---------------------------------------------------------------------------
// Roles (protocol.md §2.3, §2.4 web table)
// ---------------------------------------------------------------------------

const SAME_ROLES: ReadonlySet<string> = new Set<KnownRole>([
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
  'listbox',
  'option',
  'progressbar',
  'list',
  'listitem',
  'row',
  'tab',
  'tablist',
  'toolbar',
  'menu',
  'heading',
  'dialog',
  'alert',
  'group',
]);

const MAPPED_ROLES: Readonly<Record<string, KnownRole>> = {
  RootWebArea: 'document',
  menuitem: 'menuitem',
  menuitemcheckbox: 'menuitem',
  menuitemradio: 'menuitem',
  grid: 'grid',
  table: 'grid',
  treegrid: 'grid',
  cell: 'cell',
  gridcell: 'cell',
  columnheader: 'cell',
  rowheader: 'cell',
  alertdialog: 'dialog',
  img: 'image',
  image: 'image',
  figure: 'group',
  StaticText: 'text',
  // Chromium's internal names for the options of a drop-down <select>.
  MenuListOption: 'option',
  MenuListPopup: 'listbox',
};

/**
 * Maps a Chromium computed accessibility role to a protocol 1.0 role (protocol.md §2.4, web).
 *
 * @param axRole - `AXNode.role.value` from `Accessibility.getFullAXTree`.
 * @returns The protocol role; anything unknown is `generic`.
 *
 * @example
 * ```ts
 * import { mapAxRole } from './tree.js'; // internal module
 *
 * mapAxRole('alertdialog'); // 'dialog'
 * mapAxRole('paragraph'); // 'generic'
 * ```
 */
export function mapAxRole(axRole: string): KnownRole {
  if (SAME_ROLES.has(axRole)) return axRole as KnownRole;
  return MAPPED_ROLES[axRole] ?? 'generic';
}

const INPUT_TYPE_ROLES: Readonly<Record<string, KnownRole>> = {
  button: 'button',
  submit: 'button',
  reset: 'button',
  image: 'button',
  checkbox: 'checkbox',
  radio: 'radio',
  range: 'slider',
  number: 'spinbutton',
  search: 'searchbox',
  hidden: 'generic',
};

/**
 * The role of an element with no usable accessibility node (hidden from assistive technology,
 * or not rendered): its explicit `role` attribute, else the element's implicit ARIA role.
 * Also used to recompute the role of such a node when checking it for staleness.
 *
 * @param tag - Lower-case tag name.
 * @param attrs - Lower-case attribute names to values (`role`, `type`, `href`, `multiple`, `size`).
 * @returns A protocol role.
 *
 * @example
 * ```ts
 * implicitRole('input', new Map([['type', 'checkbox']])); // 'checkbox'
 * ```
 */
export function implicitRole(tag: string, attrs: ReadonlyMap<string, string>): KnownRole {
  const explicit = attrs.get('role')?.trim().split(/\s+/)[0];
  if (explicit !== undefined && explicit !== '') {
    const mapped = mapAxRole(explicit);
    if (mapped !== 'generic') return mapped;
  }
  switch (tag) {
    case 'a':
    case 'area':
      return attrs.has('href') ? 'link' : 'generic';
    case 'button':
      return 'button';
    case 'input':
      return INPUT_TYPE_ROLES[(attrs.get('type') ?? 'text').toLowerCase()] ?? 'textbox';
    case 'textarea':
      return 'textbox';
    case 'select':
      return attrs.has('multiple') || Number(attrs.get('size') ?? '0') > 1 ? 'listbox' : 'combobox';
    case 'option':
      return 'option';
    case 'img':
      return 'image';
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6':
      return 'heading';
    case 'ul':
    case 'ol':
    case 'menu':
      return 'list';
    case 'li':
      return 'listitem';
    case 'table':
      return 'grid';
    case 'tr':
      return 'row';
    case 'td':
    case 'th':
      return 'cell';
    case 'dialog':
      return 'dialog';
    case 'progress':
      return 'progressbar';
    case 'fieldset':
    case 'figure':
      return 'group';
    default:
      return 'generic';
  }
}

/**
 * ARIA roles whose accessible name comes from their content. Their `text` is the whole rendered
 * text of the subtree; other nodes only take their direct text (Decision D2, protocol.md §13).
 */
const NAME_FROM_CONTENT: ReadonlySet<string> = new Set<KnownRole>([
  'button',
  'link',
  'tab',
  'menuitem',
  'option',
  'heading',
  'cell',
  'row',
  'checkbox',
  'radio',
  'switch',
]);

/** True when `role` takes its `text` from the whole subtree (Decision D2). */
export function isNameFromContent(role: string): boolean {
  return NAME_FROM_CONTENT.has(role);
}

/** Elements that are never part of the normalised tree (with their subtrees). */
export const SKIPPED_TAGS: ReadonlySet<string> = new Set([
  'head',
  'script',
  'style',
  'noscript',
  'template',
  'meta',
  'link',
  'title',
  'base',
]);

/** Elements whose `disabled` attribute disables them. */
export const FORM_CONTROL_TAGS: ReadonlySet<string> = new Set([
  'button',
  'input',
  'select',
  'textarea',
  'option',
  'optgroup',
  'fieldset',
]);

/** `<input>` types whose `value` is not user data (a label or the constant `on`). */
const NON_VALUE_INPUT_TYPES: ReadonlySet<string> = new Set([
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'image',
  'hidden',
]);

/** `overflow-x`/`overflow-y` values that make an element scroll its overflowing content. */
export const SCROLLING_OVERFLOW: ReadonlySet<string> = new Set(['auto', 'scroll', 'overlay']);

const NODE_ELEMENT = 1;
const NODE_TEXT = 3;
const NODE_DOCUMENT = 9;
const NODE_FRAGMENT = 11;

// ---------------------------------------------------------------------------
// Per-element rules, shared by the full snapshot and the partial (find) snapshot
// ---------------------------------------------------------------------------

/**
 * What the normalised node of one element is built from on the DOM side. The full snapshot
 * reads it from `DOMSnapshot.captureSnapshot`; the partial snapshot of a `find` computes it in
 * the page (`NODE_FACTS_SOURCE`). Both then go through {@link elementRole} and
 * {@link elementNode}, so a node has the same fields whichever way it was captured.
 *
 * @example
 * ```ts
 * import type { ElementFacts } from './tree.js'; // internal module
 *
 * const rendered = (f: ElementFacts) => f.rendered && f.bounds.width > 0;
 * ```
 */
export interface ElementFacts {
  /** Lower-case tag name. */
  readonly tag: string;
  /** Lower-case attribute names to values. */
  readonly attrs: ReadonlyMap<string, string>;
  /** Border box relative to the top-level viewport; zeros when the element has no layout box. */
  readonly bounds: Rect;
  /** The element has a layout box. */
  readonly rendered: boolean;
  /** Computed `visibility`. */
  readonly visibility: string;
  readonly scrollable: boolean;
  /** Current value of an `<input>` or `<textarea>` (empty for other elements). */
  readonly inputValue: string;
  /** Checkedness of an `<input>` (used when the element has no accessibility node). */
  readonly inputChecked: boolean;
  /** Selectedness of an `<option>` (used when the element has no accessibility node). */
  readonly optionSelected: boolean;
}

/** Options for {@link elementNode}. */
export interface ElementNodeOptions {
  /** Lower-case attribute read into `testId`. */
  readonly testIdAttribute: string;
  /** Layout viewport without scroll bars, in CSS pixels: what `onScreen` is tested against. */
  readonly viewport: { readonly clientWidth: number; readonly clientHeight: number };
  readonly context: ContextId;
}

/**
 * The accessibility node of an element if it is usable for roles, names and states: present
 * and not ignored.
 *
 * @param ax - The element's accessibility node, if any.
 * @returns `ax`, or `undefined` when it is missing or ignored.
 */
export function usableAxNode(ax: CdpAxNode | undefined): CdpAxNode | undefined {
  return ax !== undefined && !ax.ignored ? ax : undefined;
}

/**
 * The protocol role of an element: its computed accessibility role, else its explicit or
 * implicit ARIA role, then derived from its parent (`listitem` in a list, `tab` in a tablist;
 * protocol.md §2.3).
 *
 * @param tag - Lower-case tag name.
 * @param attrs - Lower-case attribute names to values.
 * @param ax - The element's usable accessibility node ({@link usableAxNode}).
 * @param parentRole - Protocol role of the parent node in the normalised tree.
 * @returns The role.
 *
 * @example
 * ```ts
 * import { elementRole } from './tree.js'; // internal module
 *
 * elementRole('div', new Map(), undefined, 'list'); // 'listitem'
 * ```
 */
export function elementRole(
  tag: string,
  attrs: ReadonlyMap<string, string>,
  ax: CdpAxNode | undefined,
  parentRole: string,
): KnownRole {
  const role: KnownRole =
    ax?.role?.value !== undefined ? mapAxRole(String(ax.role.value)) : implicitRole(tag, attrs);
  if (parentRole === 'list' && role === 'generic') return 'listitem';
  if (parentRole === 'tablist' && role === 'button') return 'tab';
  return role;
}

/**
 * `visible` of protocol.md §2.6.1 on the web: a layout box with non-zero size, and not
 * `visibility: hidden` or `collapse`.
 *
 * @param facts - DOM-side facts of the element.
 * @returns Whether the element is visible.
 */
export function isVisible(
  facts: Pick<ElementFacts, 'rendered' | 'bounds' | 'visibility'>,
): boolean {
  return (
    facts.rendered &&
    facts.bounds.width > 0 &&
    facts.bounds.height > 0 &&
    facts.visibility !== 'hidden' &&
    facts.visibility !== 'collapse'
  );
}

/**
 * `enabled` of a node (protocol.md §2.2): not disabled according to its accessibility node,
 * `aria-disabled="true"`, or (without an accessibility node) the `disabled` attribute of a form
 * control.
 *
 * @param tag - Lower-case tag name.
 * @param attrs - Lower-case attribute names to values.
 * @param ax - The element's usable accessibility node ({@link usableAxNode}).
 * @returns Whether the node accepts input.
 */
export function elementEnabled(
  tag: string,
  attrs: ReadonlyMap<string, string>,
  ax: CdpAxNode | undefined,
): boolean {
  return !(
    axProperty(ax, 'disabled') === true ||
    attrs.get('aria-disabled') === 'true' ||
    (ax === undefined && FORM_CONTROL_TAGS.has(tag) && attrs.has('disabled'))
  );
}

/**
 * Whether a rectangle intersects the layout viewport (the `onScreen` test of §2.6.1, web).
 *
 * @param b - Bounds relative to the viewport.
 * @param viewport - Layout viewport size without scroll bars.
 * @returns `true` when some of `b` is inside the viewport.
 */
export function intersectsViewport(
  b: Rect,
  viewport: { readonly clientWidth: number; readonly clientHeight: number },
): boolean {
  return (
    b.x < viewport.clientWidth &&
    b.y < viewport.clientHeight &&
    b.x + b.width > 0 &&
    b.y + b.height > 0
  );
}

/**
 * Whether the node's `text` is computed at all: password fields and form fields have none.
 *
 * @param facts - Tag and attributes of the element.
 * @returns `true` when `text` is read from the rendered text nodes.
 */
export function hasRenderedText(facts: Pick<ElementFacts, 'tag' | 'attrs'>): boolean {
  return !(facts.tag === 'input' || facts.tag === 'textarea' || facts.tag === 'select');
}

/**
 * The normalised node fields of one element (protocol.md §2.2, web column of §2.5), except
 * `id`, `children` and `raw`.
 *
 * @param facts - DOM-side facts.
 * @param ax - The element's usable accessibility node ({@link usableAxNode}).
 * @param role - From {@link elementRole}.
 * @param text - The element's rendered text: direct text nodes, or the whole subtree when
 *   `deep` (name-from-content roles, Decision D2). Called only when {@link hasRenderedText}.
 * @param options - Test ID attribute, viewport and context.
 * @returns The node without `id`, `children` and `raw`.
 *
 * @example
 * ```ts
 * import { elementNode, type ElementFacts } from './tree.js'; // internal module
 *
 * declare const facts: ElementFacts;
 * const opts = { testIdAttribute: 'data-testid', viewport: { clientWidth: 1280, clientHeight: 720 }, context: 'web:1' };
 * elementNode(facts, undefined, 'button', () => 'Pay', opts).text; // 'Pay'
 * ```
 */
export function elementNode(
  facts: ElementFacts,
  ax: CdpAxNode | undefined,
  role: KnownRole,
  text: (deep: boolean) => string | null,
  options: ElementNodeOptions,
): Omit<UiNode, 'id' | 'children' | 'raw'> {
  const { tag, attrs, bounds } = facts;
  const visible = isVisible(facts);
  const type = (attrs.get('type') ?? '').toLowerCase();
  const password = tag === 'input' && type === 'password';

  let value: string | null = null;
  if (!password) {
    if (tag === 'textarea' || (tag === 'input' && !NON_VALUE_INPUT_TYPES.has(type))) {
      value = facts.inputValue;
      // DOMSnapshot leaves `inputValue` empty for <textarea>; its accessible value is current.
      if (value === '' && tag === 'textarea' && typeof ax?.value?.value === 'string') {
        value = ax.value.value;
      }
    } else if (ax?.value?.value !== undefined && ax.value.value !== '') {
      value = String(ax.value.value);
    }
  }

  let checked = toChecked(axProperty(ax, 'checked'));
  if (ax === undefined && tag === 'input' && (type === 'checkbox' || type === 'radio')) {
    checked = facts.inputChecked;
  }
  const expanded = axProperty(ax, 'expanded');
  const level = axProperty(ax, 'level');
  const testId = attrs.get(options.testIdAttribute);
  const hint = attrs.get('placeholder') ?? attrs.get('aria-placeholder') ?? attrs.get('title');

  return {
    role,
    name: ax === undefined ? null : normaliseText(String(ax.name?.value ?? '')),
    text: password || !hasRenderedText(facts) ? null : text(isNameFromContent(role)),
    value,
    hint: hint === undefined ? null : normaliseText(hint),
    testId: testId === undefined || testId === '' ? null : testId,
    nativeType: tag,
    bounds,
    visible,
    onScreen: visible && intersectsViewport(bounds, options.viewport),
    enabled: elementEnabled(tag, attrs, ax),
    focused: axProperty(ax, 'focused') === true,
    selected:
      axProperty(ax, 'selected') === true ||
      (ax === undefined && tag === 'option' && facts.optionSelected),
    checked,
    expanded: typeof expanded === 'boolean' ? expanded : null,
    scrollable: facts.scrollable,
    password,
    webContent: false,
    ...(role === 'heading' && typeof level === 'number' ? { level } : {}),
    context: options.context,
  };
}

/**
 * The fields of the `document` root node (protocol.md §2.7, web).
 *
 * @param docAx - The document's accessibility node (`RootWebArea`), if any.
 * @param viewport - Viewport of the snapshot.
 * @param scrollable - The document scrolls (content larger than the layout viewport).
 * @param context - Web context ID.
 * @returns The node without `id`, `children` and `raw`.
 */
export function documentNode(
  docAx: CdpAxNode | undefined,
  viewport: Viewport,
  scrollable: boolean,
  context: ContextId,
): Omit<UiNode, 'id' | 'children' | 'raw'> {
  return {
    role: 'document',
    name: normaliseText(String(docAx?.name?.value ?? '')),
    text: null,
    value: null,
    hint: null,
    testId: null,
    nativeType: '#document',
    bounds: { x: 0, y: 0, width: viewport.width, height: viewport.height },
    visible: true,
    onScreen: true,
    enabled: true,
    focused: axProperty(docAx, 'focused') === true,
    selected: false,
    checked: null,
    expanded: null,
    scrollable,
    password: false,
    webContent: false,
    context,
  };
}

// ---------------------------------------------------------------------------
// Snapshot building
// ---------------------------------------------------------------------------

/**
 * The viewport a snapshot is taken in, in CSS pixels.
 *
 * @example
 * ```ts
 * import type { Viewport } from './tree.js'; // internal module
 *
 * const vp: Viewport = { width: 1280, height: 720, clientWidth: 1265, clientHeight: 720, scale: 1 };
 * ```
 */
export interface Viewport {
  /** `innerWidth`: the screen width reported in snapshots and screenshots. */
  readonly width: number;
  readonly height: number;
  /** Layout viewport without scroll bars: what `onScreen` is tested against. */
  readonly clientWidth: number;
  readonly clientHeight: number;
  /** `devicePixelRatio`. */
  readonly scale: number;
}

/**
 * Inputs to {@link buildSnapshot}.
 *
 * @example
 * ```ts
 * import type { BuildSnapshotInput } from './tree.js'; // internal module
 *
 * declare const input: BuildSnapshotInput;
 * input.context; // 'web:9A3F…'
 * ```
 */
export interface BuildSnapshotInput {
  readonly dom: CdpCaptureSnapshot;
  readonly ax: readonly CdpAxNode[];
  readonly viewport: Viewport;
  readonly snapshotId: string;
  readonly capturedAt: string;
  readonly context: ContextId;
  /** Attribute read into `testId`. Default `data-testid`. */
  readonly testIdAttribute?: string;
  readonly maxDepth?: number;
  /** Default 5000. */
  readonly maxNodes?: number;
  readonly visibleOnly?: boolean;
  readonly includeRaw?: boolean;
  /** Capture only the subtree of the element with this backend node ID. */
  readonly rootBackendNodeId?: number;
  readonly idle?: Idle;
  /**
   * `[scrollWidth, clientWidth, scrollHeight, clientHeight]` of the elements of
   * {@link scrollCandidates}, by backend node ID, for a capture without DOM rects. An element
   * missing here is not scrollable. Ignored when the capture has `scrollRects`.
   */
  readonly scrollSizes?: ReadonlyMap<number, readonly number[]>;
  /**
   * Backend node IDs of closed `<details>` whose content is shown anyway, from
   * {@link closedDetailsProbes}. Without it, a closed `<details>` skips all but its summary.
   */
  readonly detailsShown?: ReadonlySet<number>;
}

/**
 * What the driver remembers about each node of a snapshot, to act on it later.
 *
 * @example
 * ```ts
 * import type { NodeEntry } from './tree.js'; // internal module
 *
 * const isTop = (e: NodeEntry) => e.parentId === undefined;
 * ```
 */
export interface NodeEntry {
  readonly node: UiNode;
  /** CDP `BackendNodeId` of the DOM node; stable while the document lives. */
  readonly backendNodeId: number;
  readonly parentId: string | undefined;
  /** Child-index path from the root. */
  readonly path: readonly number[];
  /** Children of the node in the normalised tree (its `children` may be left empty, below). */
  readonly childCount: number;
  /** Children of the parent, the node included (1 for the root). */
  readonly siblingCount: number;
}

/**
 * A snapshot plus the driver-side index of its nodes.
 *
 * A `tree` snapshot is complete. A `find` snapshot is partial: `entries` holds only the
 * matches and their ancestors, every node's `children` is empty, and `snapshot.nodeCount` is the
 * number of nodes searched. Code that walks a snapshot therefore goes through `entries`
 * (`parentId`, `childCount`, `siblingCount`), never through `children`.
 *
 * @example
 * ```ts
 * import type { BuiltSnapshot } from './tree.js'; // internal module
 *
 * const nodeOf = (b: BuiltSnapshot, id: string) => b.entries.get(id)?.node;
 * ```
 */
export interface BuiltSnapshot {
  readonly snapshot: UiSnapshot;
  readonly entries: ReadonlyMap<string, NodeEntry>;
}

function rareMap<T>(data: RareData<T> | undefined): Map<number, T> {
  const map = new Map<number, T>();
  if (data === undefined) return map;
  data.index.forEach((nodeIndex, i) => {
    const value = data.value[i];
    if (value !== undefined) map.set(nodeIndex, value);
  });
  return map;
}

function axProperty(node: CdpAxNode | undefined, name: string): unknown {
  return node?.properties?.find((p) => p.name === name)?.value.value;
}

function toChecked(value: unknown): Checked {
  if (value === 'true' || value === true) return true;
  if (value === 'false' || value === false) return false;
  if (value === 'mixed') return 'mixed';
  return null;
}

function rectOf(values: readonly number[] | undefined): Rect | undefined {
  if (values === undefined || values.length < 4) return undefined;
  const [x = 0, y = 0, width = 0, height = 0] = values;
  return { x, y, width, height };
}

/**
 * The `content-visibility: auto` elements of a capture whose content Chrome has never laid out
 * (P0-27k), by node index. Without the browser's own accessibility mode such content has no
 * layout objects, so the capture shows nothing of it. With that mode on (an assistive
 * technology, `--force-renderer-accessibility`) Chrome builds layout objects for it, for the
 * accessibility tree, without laying them out: every one reports an empty box at the top-left
 * corner of the viewport (the document's scroll offset), and its text nodes would otherwise
 * count as rendered. An element is listed when it has a layout box, at least one node below it
 * (up to the next such element) has a layout object, and all of those report that box. Content
 * laid out once keeps its real bounds (stale layout, see the README), so it is not listed. Laid
 * out content whose boxes are all empty and exactly at that corner would be listed too; it
 * renders nothing visible.
 *
 * @param doc - The document of a `DOMSnapshot.captureSnapshot` capture with
 *   {@link SNAPSHOT_STYLES}.
 * @param str - Reads the capture's string table.
 * @returns Node indexes of the elements whose content counts as skipped.
 */
function neverLaidOutAuto(
  doc: CdpDocumentSnapshot,
  str: (index: number | undefined) => string,
): Set<number> {
  const out = new Set<number>();
  const nodeType = doc.nodes.nodeType ?? [];
  const parentIndex = doc.nodes.parentIndex ?? [];
  const autos = new Set<number>();
  doc.layout.nodeIndex.forEach((nodeIndex, layoutIndex) => {
    // Text nodes inherit their element's computed style; only elements skip content.
    if (
      nodeType[nodeIndex] === NODE_ELEMENT &&
      str(doc.layout.styles[layoutIndex]?.[3]) === 'auto'
    ) {
      autos.add(nodeIndex);
    }
  });
  if (autos.size === 0) return out;
  const layoutOf = new Map<number, number>();
  doc.layout.nodeIndex.forEach((nodeIndex, layoutIndex) => {
    if (!layoutOf.has(nodeIndex)) layoutOf.set(nodeIndex, layoutIndex);
  });
  // A layout object that was never laid out reports an empty box at the top-left corner of the
  // viewport, in document coordinates.
  const scrollX = doc.scrollOffsetX ?? 0;
  const scrollY = doc.scrollOffsetY ?? 0;
  // Exact equality on purpose: Chrome derives both from the same scroll offset. A tolerance
  // would also match laid-out zero-size boxes near the corner.
  const unlaid = (bounds: readonly number[] | undefined): boolean =>
    bounds !== undefined &&
    bounds[0] === scrollX &&
    bounds[1] === scrollY &&
    bounds[2] === 0 &&
    bounds[3] === 0;
  // Nodes come in document order (a parent before its children): one pass finds the nearest
  // `auto` ancestor of each node and whether any laid-out node below it has real bounds.
  const nearest = new Int32Array(parentIndex.length).fill(-1);
  const seen = new Set<number>();
  const real = new Set<number>();
  for (let i = 0; i < parentIndex.length; i++) {
    const parent = parentIndex[i] ?? -1;
    if (parent < 0 || parent >= i) continue;
    const owner = autos.has(parent) ? parent : (nearest[parent] ?? -1);
    nearest[i] = owner;
    if (owner < 0) continue;
    const layoutIndex = layoutOf.get(i);
    if (layoutIndex === undefined) continue;
    seen.add(owner);
    if (!unlaid(doc.layout.bounds[layoutIndex])) real.add(owner);
  }
  for (const owner of seen) if (!real.has(owner)) out.add(owner);
  return out;
}

/**
 * The elements whose `scrollable` depends on their scroll and client sizes: elements with a
 * layout box and a scrolling `overflow-x` or `overflow-y` ({@link SCROLLING_OVERFLOW}). The
 * driver captures without DOM rects (they cost about as much as the rest of the DOM capture) and
 * reads the sizes of only these elements in the page ({@link BuildSnapshotInput.scrollSizes}).
 *
 * @param dom - A `DOMSnapshot.captureSnapshot` capture with {@link SNAPSHOT_STYLES}.
 * @returns Backend node IDs, in document order.
 *
 * @example
 * ```ts
 * import { scrollCandidates, type CdpCaptureSnapshot } from './tree.js'; // internal module
 *
 * declare const dom: CdpCaptureSnapshot;
 * scrollCandidates(dom).length; // usually a handful
 * ```
 */
export function scrollCandidates(dom: CdpCaptureSnapshot): number[] {
  const doc = dom.documents[0];
  if (doc === undefined) return [];
  const str = (index: number | undefined): string =>
    index === undefined || index < 0 ? '' : (dom.strings[index] ?? '');
  const pseudo = new Set(doc.nodes.pseudoType?.index ?? []);
  // Inside content never laid out (P0-27k) nothing scrolls, and measuring it would lay it out.
  const unrendered = neverLaidOutAuto(doc, str);
  const parentIndex = doc.nodes.parentIndex ?? [];
  const insideUnrendered = (i: number): boolean => {
    if (unrendered.size === 0) return false;
    for (let p = parentIndex[i] ?? -1; p >= 0; p = parentIndex[p] ?? -1) {
      if (unrendered.has(p)) return true;
    }
    return false;
  };
  const seen = new Set<number>();
  const out: number[] = [];
  doc.layout.nodeIndex.forEach((nodeIndex, layoutIndex) => {
    // The first layout entry of a node is the one buildSnapshot reads.
    if (seen.has(nodeIndex)) return;
    seen.add(nodeIndex);
    if (doc.nodes.nodeType?.[nodeIndex] !== NODE_ELEMENT || pseudo.has(nodeIndex)) return;
    const styles = doc.layout.styles[layoutIndex];
    if (SCROLLING_OVERFLOW.has(str(styles?.[1])) || SCROLLING_OVERFLOW.has(str(styles?.[2]))) {
      const backendNodeId = doc.nodes.backendNodeId?.[nodeIndex];
      if (backendNodeId !== undefined && !insideUnrendered(nodeIndex)) out.push(backendNodeId);
    }
  });
  return out;
}

/**
 * Closed `<details>` (no `open` attribute) whose content may be shown anyway, with the child to
 * ask: the first child element after the summary that has a layout object. CSS can style
 * `::details-content` visible, and a closing transition with `allow-discrete` keeps it visible
 * for a while; the attribute alone cannot tell. Details with no such child (text only, or never
 * laid out) are not listed: their content counts as skipped.
 *
 * @param dom - A `DOMSnapshot.captureSnapshot` capture.
 * @returns Backend node IDs of each such `<details>` and of the child to ask.
 *
 * @example
 * ```ts
 * import { closedDetailsProbes, type CdpCaptureSnapshot } from './tree.js'; // internal module
 *
 * declare const dom: CdpCaptureSnapshot;
 * closedDetailsProbes(dom); // [{ details: 12, child: 15 }]
 * ```
 */
export function closedDetailsProbes(
  dom: CdpCaptureSnapshot,
): { readonly details: number; readonly child: number }[] {
  const doc = dom.documents[0];
  if (doc === undefined) return [];
  const nodes = doc.nodes;
  const str = (index: number | undefined): string =>
    index === undefined || index < 0 ? '' : (dom.strings[index] ?? '');
  const laidOut = new Set(doc.layout.nodeIndex);
  const pseudo = new Set(nodes.pseudoType?.index ?? []);
  const userAgent = new Set<number>();
  const shadowKind = nodes.shadowRootType;
  shadowKind?.index.forEach((nodeIndex, k) => {
    if (str(shadowKind.value[k]) === 'user-agent') userAgent.add(nodeIndex);
  });
  const parentIndex = nodes.parentIndex ?? [];
  const tagOf = (i: number): string => str(nodes.nodeName?.[i]).toLowerCase();
  const isOpen = (i: number): boolean => {
    const flat = nodes.attributes?.[i] ?? [];
    for (let k = 0; k < flat.length; k += 2) if (str(flat[k]).toLowerCase() === 'open') return true;
    return false;
  };
  const kids = new Map<number, number[]>();
  for (let i = 0; i < parentIndex.length; i++) {
    const parent = parentIndex[i] ?? -1;
    if (parent < 0 || nodes.nodeType?.[i] !== NODE_ELEMENT) continue;
    if (userAgent.has(i) || pseudo.has(i) || SKIPPED_TAGS.has(tagOf(i))) continue;
    if (nodes.nodeType?.[parent] !== NODE_ELEMENT || tagOf(parent) !== 'details') continue;
    const list = kids.get(parent) ?? [];
    list.push(i);
    kids.set(parent, list);
  }
  const out: { details: number; child: number }[] = [];
  for (const [details, list] of kids) {
    if (isOpen(details)) continue;
    const summary = list.find((c) => tagOf(c) === 'summary');
    const child = list.find((c) => c !== summary && laidOut.has(c));
    const detailsId = nodes.backendNodeId?.[details];
    const childId = child === undefined ? undefined : nodes.backendNodeId?.[child];
    if (detailsId !== undefined && childId !== undefined) {
      out.push({ details: detailsId, child: childId });
    }
  }
  return out;
}

/**
 * Builds the normalised UI tree (protocol.md §2) of one page from a `DOMSnapshot.captureSnapshot`
 * capture (structure, attributes, layout, computed styles) joined with
 * `Accessibility.getFullAXTree` (roles, names, states) by backend node ID.
 *
 * The tree follows the DOM: one node per rendered or hidden element, shadow trees inlined
 * under their host, `head`/`script`/`style` and similar left out, text nodes folded into their
 * element's `text` (Decision D2). Bounds are relative to the top-level viewport (§2.6).
 *
 * Phase 0 limits: only the main frame (an `iframe` is a leaf `generic` node), and a node that
 * is hidden from assistive technology gets its role from its tag.
 *
 * @param input - CDP captures, viewport and options.
 * @returns The snapshot and an index from node ID to backend node ID, parent and path.
 *
 * @example
 * ```ts
 * import { buildSnapshot, type BuildSnapshotInput } from './tree.js'; // internal module
 *
 * declare const input: BuildSnapshotInput;
 * const { snapshot, entries } = buildSnapshot(input);
 * snapshot.root.role; // 'document'
 * entries.get('n0')?.backendNodeId;
 * ```
 */
export function buildSnapshot(input: BuildSnapshotInput): BuiltSnapshot | undefined {
  const { dom, viewport } = input;
  const doc = dom.documents[0];
  if (doc === undefined) throw new Error('DOMSnapshot.captureSnapshot returned no document');
  const strings = dom.strings;
  const str = (index: number | undefined): string =>
    index === undefined || index < 0 ? '' : (strings[index] ?? '');
  const nodes = doc.nodes;
  const parentIndex = nodes.parentIndex ?? [];
  const nodeType = nodes.nodeType ?? [];
  const count = parentIndex.length;

  const children: number[][] = Array.from({ length: count }, () => []);
  for (let i = 0; i < count; i++) {
    const parent = parentIndex[i] ?? -1;
    if (parent >= 0) children[parent]?.push(i);
  }
  const shadowRootType = rareMap(nodes.shadowRootType);
  const inputValue = rareMap(nodes.inputValue);
  const pseudo = rareMap(nodes.pseudoType);
  const inputChecked = new Set(nodes.inputChecked?.index ?? []);
  const optionSelected = new Set(nodes.optionSelected?.index ?? []);

  const layoutOf = new Map<number, number>();
  doc.layout.nodeIndex.forEach((nodeIndex, layoutIndex) => {
    if (!layoutOf.has(nodeIndex)) layoutOf.set(nodeIndex, layoutIndex);
  });
  const unrenderedAuto = neverLaidOutAuto(doc, str);

  const axByBackend = new Map<number, CdpAxNode>();
  for (const axNode of input.ax) {
    if (axNode.backendDOMNodeId === undefined) continue;
    const seen = axByBackend.get(axNode.backendDOMNodeId);
    if (seen === undefined || (seen.ignored && !axNode.ignored)) {
      axByBackend.set(axNode.backendDOMNodeId, axNode);
    }
  }

  const scrollX = doc.scrollOffsetX ?? 0;
  const scrollY = doc.scrollOffsetY ?? 0;
  const testIdAttribute = (input.testIdAttribute ?? 'data-testid').toLowerCase();
  const maxNodes = input.maxNodes ?? 5000;
  const maxDepth = input.maxDepth ?? Number.POSITIVE_INFINITY;
  const frameId = str(doc.frameId);
  const backendOf = new Map<UiNode, number>();
  let assigned = 0;
  let truncated = false;

  const attributesOf = (i: number): Map<string, string> => {
    const flat = nodes.attributes?.[i] ?? [];
    const map = new Map<string, string>();
    for (let k = 0; k + 1 < flat.length; k += 2) {
      map.set(str(flat[k]).toLowerCase(), str(flat[k + 1]));
    }
    return map;
  };

  // DOMSnapshot puts shadow-tree nodes directly under their host and tags them with the kind of
  // shadow root they belong to. User-agent shadow trees (form control internals) are skipped.
  const shadowKind = (i: number): string => str(shadowRootType.get(i));
  const isUserAgentShadow = (i: number): boolean => shadowKind(i) === 'user-agent';
  const isShadowChild = (i: number): boolean =>
    shadowKind(i) === 'open' || shadowKind(i) === 'closed';

  const firstSummary = (i: number): number | undefined =>
    (children[i] ?? []).find(
      (c) =>
        nodeType[c] === NODE_ELEMENT &&
        !isUserAgentShadow(c) &&
        str(nodes.nodeName?.[c]).toLowerCase() === 'summary',
    );

  /**
   * Whether element `i` skips the part of its content that `child` belongs to, whatever was
   * rendered before: `content-visibility: hidden` (also what `hidden="until-found"` sets), or a
   * closed `<details>`, which puts everything but its first `<summary>` in a user-agent slot with
   * `content-visibility: hidden` (unless {@link BuildSnapshotInput.detailsShown} says that slot
   * is shown anyway). DOMSnapshot keeps the layout objects of such content when it
   * was rendered earlier (a `<details>` opened, then closed), so their stale boxes and text are
   * dropped here; the page scripts of `find` treat it the same way (`skipsContent`).
   * `content-visibility: auto` is decided here only for content never laid out, which has
   * layout objects when the browser's accessibility mode is on ({@link neverLaidOutAuto});
   * otherwise see the README.
   */
  const skipsContent = (i: number, child: number): boolean => {
    if (unrenderedAuto.has(i)) return true;
    const layoutIndex = layoutOf.get(i);
    if (layoutIndex !== undefined && str(doc.layout.styles[layoutIndex]?.[3]) === 'hidden') {
      return true;
    }
    if (nodeType[i] !== NODE_ELEMENT || str(nodes.nodeName?.[i]).toLowerCase() !== 'details') {
      return false;
    }
    if (attributesOf(i).has('open')) return false;
    // Closed, but its content is shown (::details-content styled visible, a closing
    // transition): the page says so for the first laid-out child (closedDetailsProbes).
    if (input.detailsShown?.has(nodes.backendNodeId?.[i] ?? -1) === true) return false;
    return child !== firstSummary(i);
  };

  /** Whether node `i` is inside content that an ancestor skips ({@link skipsContent}). */
  const skippedAt = (i: number): boolean => {
    for (let child = i, p = parentIndex[i] ?? -1; p >= 0; child = p, p = parentIndex[p] ?? -1) {
      if (skipsContent(p, child)) return true;
    }
    return false;
  };

  /**
   * Rendered text of node `i`: its direct text children, or every descendant text when `deep`.
   * `skipped`: `i` is inside skipped content, so none of its text is rendered.
   */
  const renderedText = (i: number, deep: boolean, skipped: boolean): string | null => {
    let out = '';
    const visit = (parent: number, parentSkipped: boolean): void => {
      for (const child of children[parent] ?? []) {
        const type = nodeType[child];
        if (isUserAgentShadow(child)) continue;
        const childSkipped = parentSkipped || skipsContent(parent, child);
        if (type === NODE_TEXT) {
          if (!childSkipped && layoutOf.has(child)) out += str(nodes.nodeValue?.[child]);
        } else if (deep && type === NODE_ELEMENT && !pseudo.has(child)) {
          visit(child, childSkipped);
        } else if (deep && type === NODE_FRAGMENT) {
          visit(child, childSkipped);
        }
      }
    };
    visit(i, skipped);
    return normaliseText(out);
  };

  const nodeOptions: ElementNodeOptions = { testIdAttribute, viewport, context: input.context };
  const scrollRects = doc.layout.scrollRects;
  const clientRects = doc.layout.clientRects;

  /** `skipped`: the element is inside content an ancestor skips, so it has no box. */
  const buildElement = (
    i: number,
    depth: number,
    parentRole: string,
    skipped: boolean,
  ): UiNode[] => {
    const tag = str(nodes.nodeName?.[i]).toLowerCase();
    if (SKIPPED_TAGS.has(tag) || pseudo.has(i)) return [];
    if (depth > maxDepth || assigned >= maxNodes) {
      truncated = true;
      return [];
    }
    const attrs = attributesOf(i);
    const backendNodeId = nodes.backendNodeId?.[i] ?? -1;
    const layoutIndex = skipped ? undefined : layoutOf.get(i);
    const absolute = layoutIndex === undefined ? undefined : rectOf(doc.layout.bounds[layoutIndex]);
    const styles = layoutIndex === undefined ? undefined : doc.layout.styles[layoutIndex];
    const bounds: Rect =
      absolute === undefined
        ? { x: 0, y: 0, width: 0, height: 0 }
        : {
            x: absolute.x - scrollX,
            y: absolute.y - scrollY,
            width: absolute.width,
            height: absolute.height,
          };

    let scrollable = false;
    if (layoutIndex !== undefined) {
      const overflowX = str(styles?.[1]);
      const overflowY = str(styles?.[2]);
      if (scrollRects !== undefined && clientRects !== undefined) {
        // A capture with DOM rects (recorded fixtures).
        const scroll = rectOf(scrollRects[layoutIndex]);
        const client = rectOf(clientRects[layoutIndex]);
        if (scroll !== undefined && client !== undefined) {
          scrollable =
            (SCROLLING_OVERFLOW.has(overflowX) && scroll.width > client.width) ||
            (SCROLLING_OVERFLOW.has(overflowY) && scroll.height > client.height);
        }
      } else {
        const [scrollWidth = 0, clientWidth = 0, scrollHeight = 0, clientHeight = 0] =
          input.scrollSizes?.get(backendNodeId) ?? [];
        scrollable =
          (SCROLLING_OVERFLOW.has(overflowX) && scrollWidth > clientWidth) ||
          (SCROLLING_OVERFLOW.has(overflowY) && scrollHeight > clientHeight);
      }
    }

    const facts: ElementFacts = {
      tag,
      attrs,
      bounds,
      rendered: absolute !== undefined,
      visibility: str(styles?.[0]),
      scrollable,
      inputValue: str(inputValue.get(i)),
      inputChecked: inputChecked.has(i),
      optionSelected: optionSelected.has(i),
    };
    if (input.visibleOnly === true && !isVisible(facts)) {
      return buildChildren(i, depth, parentRole, skipped);
    }
    const usableAx = usableAxNode(axByBackend.get(backendNodeId));
    const role = elementRole(tag, attrs, usableAx, parentRole);
    const fields = elementNode(
      facts,
      usableAx,
      role,
      (deep) => renderedText(i, deep, skipped),
      nodeOptions,
    );

    const id = `n${assigned++}`;
    const kids = buildChildren(i, depth + 1, role, skipped);

    let raw: Record<string, unknown> | undefined;
    if (input.includeRaw === true) {
      raw = { tag, backendNodeId, frameId };
      const domId = attrs.get('id');
      if (domId !== undefined && domId !== '') raw['domId'] = domId;
      const classList = (attrs.get('class') ?? '').split(/\s+/).filter((c) => c !== '');
      if (classList.length > 0) raw['classList'] = classList;
      for (const key of ['name', 'type', 'href'] as const) {
        const v = attrs.get(key);
        if (v !== undefined) raw[key] = v;
      }
      if (usableAx?.role?.value !== undefined) raw['axRole'] = String(usableAx.role.value);
      if ((children[i] ?? []).some((c) => isShadowChild(c) || nodeType[c] === NODE_FRAGMENT)) {
        raw['shadowHost'] = true;
      }
    }

    const node: UiNode = {
      id,
      ...fields,
      ...(raw === undefined ? {} : { raw }),
      children: kids,
    };
    backendOf.set(node, backendNodeId);
    return [node];
  };

  /** `skipped`: element `i` is inside skipped content (its children are too). */
  const buildChildren = (
    i: number,
    depth: number,
    parentRole: string,
    skipped: boolean,
  ): UiNode[] => {
    const out: UiNode[] = [];
    for (const child of children[i] ?? []) {
      const type = nodeType[child];
      if (isUserAgentShadow(child)) continue;
      const childSkipped = skipped || skipsContent(i, child);
      if (type === NODE_ELEMENT) out.push(...buildElement(child, depth, parentRole, childSkipped));
      else if (type === NODE_FRAGMENT) {
        out.push(...buildChildren(child, depth, parentRole, childSkipped));
      }
    }
    return out;
  };

  let root: UiNode;
  if (input.rootBackendNodeId !== undefined) {
    const index = (nodes.backendNodeId ?? []).indexOf(input.rootBackendNodeId);
    if (index < 0) return undefined;
    if (nodeType[index] !== NODE_DOCUMENT) {
      const parent = parentIndex[index] ?? -1;
      const parentAx = axByBackend.get(nodes.backendNodeId?.[parent] ?? -1);
      const parentRole =
        parentAx !== undefined && !parentAx.ignored && parentAx.role?.value !== undefined
          ? mapAxRole(String(parentAx.role.value))
          : 'generic';
      const built = buildElement(index, 0, parentRole, skippedAt(index));
      if (built.length !== 1 || built[0] === undefined) return undefined;
      root = built[0];
      return finish(root);
    }
  }

  const docIndex = nodeType.indexOf(NODE_DOCUMENT);
  const docBackend = nodes.backendNodeId?.[docIndex] ?? -1;
  const docAx = axByBackend.get(docBackend);
  const contentWidth = doc.contentWidth ?? 0;
  const contentHeight = doc.contentHeight ?? 0;
  const docId = `n${assigned++}`;
  root = {
    id: docId,
    ...documentNode(
      docAx,
      viewport,
      contentWidth > viewport.clientWidth || contentHeight > viewport.clientHeight,
      input.context,
    ),
    ...(input.includeRaw === true
      ? { raw: { tag: '#document', backendNodeId: docBackend, frameId } }
      : {}),
    children: buildChildren(docIndex, 1, 'document', false),
  };
  backendOf.set(root, docBackend);
  return finish(root);

  function finish(top: UiNode): BuiltSnapshot {
    const entries = new Map<string, NodeEntry>();
    const walk = (
      node: UiNode,
      parentId: string | undefined,
      path: readonly number[],
      siblingCount: number,
    ): void => {
      entries.set(node.id, {
        node,
        backendNodeId: backendOf.get(node) ?? -1,
        parentId,
        path,
        childCount: node.children.length,
        siblingCount,
      });
      node.children.forEach((child, index) =>
        walk(child, node.id, [...path, index], node.children.length),
      );
    };
    walk(top, undefined, [], 1);
    const screen: ScreenInfo = {
      width: viewport.width,
      height: viewport.height,
      scale: viewport.scale,
      rotation: 0,
      orientation: viewport.width >= viewport.height ? 'landscape' : 'portrait',
    };
    const snapshot: UiSnapshot = {
      snapshotId: input.snapshotId,
      capturedAt: input.capturedAt,
      platform: 'web',
      screen,
      ...(input.idle === undefined ? {} : { idle: input.idle }),
      root: top,
      nodeCount: entries.size,
      truncated,
    };
    return { snapshot, entries };
  }
}

/**
 * The fields compared to decide whether a node reference is stale (protocol.md §7.2).
 *
 * @param node - A snapshot node.
 * @returns Its fingerprint.
 *
 * @example
 * ```ts
 * import { fingerprintOf } from './tree.js'; // internal module
 *
 * declare const node: import('@prismtest/core').UiNode;
 * fingerprintOf(node).nativeType; // 'button'
 * ```
 */
export function fingerprintOf(node: UiNode): NodeFingerprint {
  return {
    role: node.role,
    testId: node.testId,
    nativeType: node.nativeType,
    text: node.text,
    name: node.name,
  };
}
