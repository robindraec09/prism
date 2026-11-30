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

/** `DOMSnapshot.LayoutTreeSnapshot`, captured with {@link SNAPSHOT_STYLES} and DOM rects. */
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
 * `styles` arrays follow it.
 */
export const SNAPSHOT_STYLES = ['visibility', 'overflow-x', 'overflow-y'] as const;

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

/** Elements that are never part of the normalised tree. */
const SKIPPED_TAGS: ReadonlySet<string> = new Set([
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

const FORM_CONTROL_TAGS: ReadonlySet<string> = new Set([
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

const SCROLLING_OVERFLOW: ReadonlySet<string> = new Set(['auto', 'scroll', 'overlay']);

const NODE_ELEMENT = 1;
const NODE_TEXT = 3;
const NODE_DOCUMENT = 9;
const NODE_FRAGMENT = 11;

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
}

/**
 * A snapshot plus the driver-side index of its nodes.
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

  /** Rendered text of node `i`: its direct text children, or every descendant text when `deep`. */
  const renderedText = (i: number, deep: boolean): string | null => {
    let out = '';
    const visit = (parent: number): void => {
      for (const child of children[parent] ?? []) {
        const type = nodeType[child];
        if (isUserAgentShadow(child)) continue;
        if (type === NODE_TEXT) {
          if (layoutOf.has(child)) out += str(nodes.nodeValue?.[child]);
        } else if (deep && type === NODE_ELEMENT && !pseudo.has(child)) {
          visit(child);
        } else if (deep && type === NODE_FRAGMENT) {
          visit(child);
        }
      }
    };
    visit(i);
    return normaliseText(out);
  };

  const viewportRect = { width: viewport.clientWidth, height: viewport.clientHeight };
  const intersectsViewport = (b: Rect): boolean =>
    b.x < viewportRect.width &&
    b.y < viewportRect.height &&
    b.x + b.width > 0 &&
    b.y + b.height > 0;

  const buildElement = (i: number, depth: number, parentRole: string): UiNode[] => {
    const tag = str(nodes.nodeName?.[i]).toLowerCase();
    if (SKIPPED_TAGS.has(tag) || pseudo.has(i)) return [];
    if (depth > maxDepth || assigned >= maxNodes) {
      truncated = true;
      return [];
    }
    const attrs = attributesOf(i);
    const backendNodeId = nodes.backendNodeId?.[i] ?? -1;
    const layoutIndex = layoutOf.get(i);
    const absolute = layoutIndex === undefined ? undefined : rectOf(doc.layout.bounds[layoutIndex]);
    const styles = layoutIndex === undefined ? undefined : doc.layout.styles[layoutIndex];
    const visibility = str(styles?.[0]);
    const bounds: Rect =
      absolute === undefined
        ? { x: 0, y: 0, width: 0, height: 0 }
        : {
            x: absolute.x - scrollX,
            y: absolute.y - scrollY,
            width: absolute.width,
            height: absolute.height,
          };
    const visible =
      absolute !== undefined &&
      bounds.width > 0 &&
      bounds.height > 0 &&
      visibility !== 'hidden' &&
      visibility !== 'collapse';

    if (input.visibleOnly === true && !visible) {
      return buildChildren(i, depth, parentRole);
    }

    const ax = axByBackend.get(backendNodeId);
    const usableAx = ax !== undefined && !ax.ignored ? ax : undefined;
    let role: KnownRole =
      usableAx?.role?.value !== undefined
        ? mapAxRole(String(usableAx.role.value))
        : implicitRole(tag, attrs);
    if (parentRole === 'list' && role === 'generic') role = 'listitem';
    else if (parentRole === 'tablist' && role === 'button') role = 'tab';

    const type = (attrs.get('type') ?? '').toLowerCase();
    const password = tag === 'input' && type === 'password';
    const isFormField = tag === 'input' || tag === 'textarea' || tag === 'select';

    let value: string | null = null;
    if (!password) {
      if (tag === 'textarea' || (tag === 'input' && !NON_VALUE_INPUT_TYPES.has(type))) {
        value = str(inputValue.get(i));
      } else if (usableAx?.value?.value !== undefined && usableAx.value.value !== '') {
        value = String(usableAx.value.value);
      }
    }

    const disabled =
      axProperty(usableAx, 'disabled') === true ||
      attrs.get('aria-disabled') === 'true' ||
      (usableAx === undefined && FORM_CONTROL_TAGS.has(tag) && attrs.has('disabled'));

    let checked = toChecked(axProperty(usableAx, 'checked'));
    if (usableAx === undefined && tag === 'input' && (type === 'checkbox' || type === 'radio')) {
      checked = inputChecked.has(i);
    }
    const expanded = axProperty(usableAx, 'expanded');
    const level = axProperty(usableAx, 'level');

    let scrollable = false;
    if (layoutIndex !== undefined) {
      const overflowX = str(styles?.[1]);
      const overflowY = str(styles?.[2]);
      const scroll = rectOf(doc.layout.scrollRects?.[layoutIndex]);
      const client = rectOf(doc.layout.clientRects?.[layoutIndex]);
      if (scroll !== undefined && client !== undefined) {
        scrollable =
          (SCROLLING_OVERFLOW.has(overflowX) && scroll.width > client.width) ||
          (SCROLLING_OVERFLOW.has(overflowY) && scroll.height > client.height);
      }
    }

    const testId = attrs.get(testIdAttribute);
    const hint = attrs.get('placeholder') ?? attrs.get('aria-placeholder') ?? attrs.get('title');
    const id = `n${assigned++}`;
    const kids = buildChildren(i, depth + 1, role);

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
      role,
      name: usableAx === undefined ? null : normaliseText(String(usableAx.name?.value ?? '')),
      text: password || isFormField ? null : renderedText(i, isNameFromContent(role)),
      value,
      hint: hint === undefined ? null : normaliseText(hint),
      testId: testId === undefined || testId === '' ? null : testId,
      nativeType: tag,
      bounds,
      visible,
      onScreen: visible && intersectsViewport(bounds),
      enabled: !disabled,
      focused: axProperty(usableAx, 'focused') === true,
      selected:
        axProperty(usableAx, 'selected') === true ||
        (usableAx === undefined && tag === 'option' && optionSelected.has(i)),
      checked,
      expanded: typeof expanded === 'boolean' ? expanded : null,
      scrollable,
      password,
      webContent: false,
      ...(role === 'heading' && typeof level === 'number' ? { level } : {}),
      context: input.context,
      ...(raw === undefined ? {} : { raw }),
      children: kids,
    };
    backendOf.set(node, backendNodeId);
    return [node];
  };

  const buildChildren = (i: number, depth: number, parentRole: string): UiNode[] => {
    const out: UiNode[] = [];
    for (const child of children[i] ?? []) {
      const type = nodeType[child];
      if (isUserAgentShadow(child)) continue;
      if (type === NODE_ELEMENT) out.push(...buildElement(child, depth, parentRole));
      else if (type === NODE_FRAGMENT) {
        out.push(...buildChildren(child, depth, parentRole));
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
      const built = buildElement(index, 0, parentRole);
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
    scrollable: contentWidth > viewport.clientWidth || contentHeight > viewport.clientHeight,
    password: false,
    webContent: false,
    context: input.context,
    ...(input.includeRaw === true
      ? { raw: { tag: '#document', backendNodeId: docBackend, frameId } }
      : {}),
    children: buildChildren(docIndex, 1, 'document'),
  };
  backendOf.set(root, docBackend);
  return finish(root);

  function finish(top: UiNode): BuiltSnapshot {
    const entries = new Map<string, NodeEntry>();
    const walk = (node: UiNode, parentId: string | undefined, path: readonly number[]): void => {
      entries.set(node.id, { node, backendNodeId: backendOf.get(node) ?? -1, parentId, path });
      node.children.forEach((child, index) => walk(child, node.id, [...path, index]));
    };
    walk(top, undefined, []);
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
