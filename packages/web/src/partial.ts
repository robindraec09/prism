/**
 * Partial snapshots for `find` (P0-06b): the matches of a `css`, `xpath` or `testId` locator and
 * their ancestors, built from facts the page computes and one `Accessibility.getPartialAXTree`
 * per node, instead of `DOMSnapshot.captureSnapshot` plus `Accessibility.getFullAXTree` of the
 * whole page. Nodes go through the same rules as the full snapshot (`elementRole`,
 * `elementNode` in `tree.ts`), so a match has the fields `tree()` would give it.
 */
import type { ContextId, Idle, KnownRole, UiNode } from '@prismtest/core';

import {
  documentNode,
  usableAxNode,
  elementEnabled,
  elementNode,
  elementRole,
  hasRenderedText,
  intersectsViewport,
  isNameFromContent,
  isVisible,
  type BuiltSnapshot,
  type CdpAxNode,
  type ElementFacts,
  type NodeEntry,
  type Viewport,
} from './tree.js';

/**
 * One candidate of a find, as `FIND_SOURCE` describes it: `d` for the document node, else tag,
 * bounds, layout box, visibility, `aria-disabled="true"` and `disabled` attribute.
 *
 * @example
 * ```ts
 * import type { CandidateFact } from './partial.js'; // internal module
 *
 * const fact: CandidateFact = { t: 'button', b: [0, 0, 80, 20], r: true, vis: 'visible', ad: false, da: false };
 * ```
 */
export interface CandidateFact {
  readonly d?: 1;
  readonly t?: string;
  readonly b?: readonly number[];
  readonly r?: boolean;
  readonly vis?: string;
  readonly ad?: boolean;
  readonly da?: boolean;
  /** `enabled` when the page could tell for sure (`1` or `0`); `null` when the AX tree decides. */
  readonly en?: 0 | 1 | null;
}

/**
 * One chain element (a match or an ancestor of one), as `FIND_CHAIN_SOURCE` describes it.
 * Parents come before their children; the document, when present, is first.
 *
 * @example
 * ```ts
 * import type { ChainFact } from './partial.js'; // internal module
 *
 * const doc: ChainFact = { d: 1, c: 1, sw: 1280, sh: 720 };
 * ```
 */
export interface ChainFact {
  /** Set for the document node. */
  readonly d?: 1;
  /** Index of the parent in the chain. */
  readonly p?: number;
  /** Index among the parent's children. */
  readonly i?: number;
  /** Number of children. */
  readonly c: number;
  /** Lower-case tag. */
  readonly t?: string;
  /** Attributes (lower-case names). */
  readonly a?: readonly (readonly [string, string])[];
  readonly iv?: string;
  readonly ck?: boolean;
  readonly os?: boolean;
  readonly b?: readonly number[];
  readonly r?: boolean;
  readonly vis?: string;
  readonly sc?: boolean;
  /** Document scroll size. */
  readonly sw?: number;
  readonly sh?: number;
}

/** A chain element with what CDP adds to the page's facts. */
export interface ChainNode {
  readonly facts: ChainFact;
  readonly backendNodeId: number;
  /** Its usable accessibility node (present and not ignored), if any. */
  readonly ax: CdpAxNode | undefined;
}

/**
 * The usable accessibility node of a DOM node from an `Accessibility.getPartialAXTree` answer,
 * chosen as `buildSnapshot` chooses from the full tree: the nodes for that backend node ID, a
 * non-ignored one first; `undefined` when there is none or it is ignored.
 *
 * @param nodes - The answer's nodes.
 * @param backendNodeId - The DOM node.
 * @returns Its usable accessibility node.
 *
 * @example
 * ```ts
 * import { pickAxNode } from './partial.js'; // internal module
 *
 * pickAxNode([{ nodeId: '1', ignored: false, backendDOMNodeId: 7, role: { value: 'button' } }], 7)?.role?.value; // 'button'
 * ```
 */
export function pickAxNode(
  nodes: readonly CdpAxNode[],
  backendNodeId: number,
): CdpAxNode | undefined {
  const own = nodes.filter((node) => node.backendDOMNodeId === backendNodeId);
  return usableAxNode(own.find((node) => !node.ignored) ?? own[0]);
}

function rect(values: readonly number[] | undefined): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const [x = 0, y = 0, width = 0, height = 0] = values ?? [];
  return { x, y, width, height };
}

function elementFacts(fact: ChainFact): ElementFacts {
  return {
    tag: fact.t ?? '',
    attrs: new Map(fact.a ?? []),
    bounds: rect(fact.b),
    rendered: fact.r === true,
    visibility: fact.vis ?? '',
    scrollable: fact.sc === true,
    inputValue: fact.iv ?? '',
    inputChecked: fact.ck === true,
    optionSelected: fact.os === true,
  };
}

/**
 * The `visible`, `onScreen` and (given the accessibility node) `enabled` state of a candidate,
 * for the locator's `filter`.
 *
 * @param fact - The candidate's facts.
 * @param viewport - Layout viewport size.
 * @param ax - Its usable accessibility node, when `enabled` is needed and the page could not
 *   tell (`fact.en` is `null`).
 * @returns The state, with the same rules as the snapshot.
 *
 * @example
 * ```ts
 * import { candidateState } from './partial.js'; // internal module
 *
 * candidateState({ t: 'a', b: [0, 0, 10, 10], r: true, vis: 'visible' }, { clientWidth: 800, clientHeight: 600 });
 * // { visible: true, onScreen: true, enabled: true }
 * ```
 */
export function candidateState(
  fact: CandidateFact,
  viewport: { readonly clientWidth: number; readonly clientHeight: number },
  ax?: CdpAxNode,
): { visible: boolean; onScreen: boolean; enabled: boolean } {
  if (fact.d === 1) return { visible: true, onScreen: true, enabled: true };
  const bounds = rect(fact.b);
  const visible = isVisible({ rendered: fact.r === true, bounds, visibility: fact.vis ?? '' });
  const attrs = new Map<string, string>();
  if (fact.ad === true) attrs.set('aria-disabled', 'true');
  if (fact.da === true) attrs.set('disabled', '');
  return {
    visible,
    onScreen: visible && intersectsViewport(bounds, viewport),
    enabled:
      fact.en === 0 || fact.en === 1 ? fact.en === 1 : elementEnabled(fact.t ?? '', attrs, ax),
  };
}

/**
 * Roles of the chain, parents first, so each element's role can be derived from its parent's
 * (protocol.md §2.3).
 *
 * @param chain - Chain elements, parents before children.
 * @returns One role per element.
 */
export function chainRoles(chain: readonly ChainNode[]): KnownRole[] {
  const roles: KnownRole[] = [];
  chain.forEach(({ facts, ax }, index) => {
    if (facts.d === 1) {
      roles[index] = 'document';
      return;
    }
    const parentRole = facts.p === undefined ? 'generic' : (roles[facts.p] ?? 'generic');
    roles[index] = elementRole(facts.t ?? '', new Map(facts.a ?? []), ax, parentRole);
  });
  return roles;
}

/**
 * Which text each chain element needs (`FIND_TEXT_SOURCE` flags): `-1` none (document, form
 * fields, password fields), `1` the whole subtree (name-from-content roles), else `0`.
 *
 * @param chain - Chain elements.
 * @param roles - From {@link chainRoles}.
 * @returns One flag per element.
 */
export function textFlags(chain: readonly ChainNode[], roles: readonly KnownRole[]): number[] {
  return chain.map(({ facts }, index) => {
    if (facts.d === 1) return -1;
    const element = { tag: facts.t ?? '', attrs: new Map(facts.a ?? []) };
    if (!hasRenderedText(element)) return -1;
    if (element.tag === 'input' && (element.attrs.get('type') ?? '').toLowerCase() === 'password') {
      return -1;
    }
    return isNameFromContent(roles[index] ?? 'generic') ? 1 : 0;
  });
}

/** Inputs to {@link buildPartialSnapshot}. */
export interface PartialSnapshotInput {
  readonly chain: readonly ChainNode[];
  readonly roles: readonly KnownRole[];
  /** Rendered text per chain element, as {@link textFlags} asked for. */
  readonly texts: readonly (string | null)[];
  /** Chain indices of the matches, in document order. */
  readonly matches: readonly number[];
  readonly viewport: Viewport;
  readonly snapshotId: string;
  readonly capturedAt: string;
  readonly context: ContextId;
  /** Lower-case test ID attribute. */
  readonly testIdAttribute: string;
  /** Nodes in the normalised tree (`searched`). */
  readonly searched: number;
  readonly idle?: Idle;
}

/**
 * Builds the partial snapshot of a find: an entry per chain element (ID `n<chain index>`) with
 * the node fields of the full snapshot, `children` left empty, and `childCount`,
 * `siblingCount` and `path` from the page.
 *
 * @param input - Chain, roles, texts, matches and snapshot details.
 * @returns The snapshot and the match entries in document order.
 *
 * @example
 * ```ts
 * import { buildPartialSnapshot, type PartialSnapshotInput } from './partial.js'; // internal module
 *
 * declare const input: PartialSnapshotInput;
 * const { built, matches } = buildPartialSnapshot(input);
 * matches[0]?.path; // [0, 1, 3]
 * ```
 */
export function buildPartialSnapshot(input: PartialSnapshotInput): {
  built: BuiltSnapshot;
  matches: NodeEntry[];
} {
  const { chain, viewport, context } = input;
  const entries = new Map<string, NodeEntry>();
  const byIndex: NodeEntry[] = [];
  const nodeOptions = { testIdAttribute: input.testIdAttribute, viewport, context };
  chain.forEach(({ facts, backendNodeId, ax }, index) => {
    const id = `n${index}`;
    const parent = facts.p === undefined ? undefined : byIndex[facts.p];
    let fields: Omit<UiNode, 'id' | 'children' | 'raw'>;
    if (facts.d === 1) {
      const scrollable =
        (facts.sw ?? 0) > viewport.clientWidth || (facts.sh ?? 0) > viewport.clientHeight;
      fields = documentNode(ax, viewport, scrollable, context);
    } else {
      const text = input.texts[index] ?? null;
      fields = elementNode(
        elementFacts(facts),
        ax,
        input.roles[index] ?? 'generic',
        () => text,
        nodeOptions,
      );
    }
    const entry: NodeEntry = {
      node: { id, ...fields, children: [] },
      backendNodeId,
      parentId: parent?.node.id,
      path: parent === undefined ? [] : [...parent.path, facts.i ?? 0],
      childCount: facts.c,
      siblingCount: parent === undefined ? 1 : parent.childCount,
    };
    byIndex[index] = entry;
    entries.set(id, entry);
  });
  const root =
    byIndex[0]?.node.role === 'document'
      ? byIndex[0].node
      : { id: 'root', ...documentNode(undefined, viewport, false, context), children: [] };
  const built: BuiltSnapshot = {
    snapshot: {
      snapshotId: input.snapshotId,
      capturedAt: input.capturedAt,
      platform: 'web',
      screen: {
        width: viewport.width,
        height: viewport.height,
        scale: viewport.scale,
        rotation: 0,
        orientation: viewport.width >= viewport.height ? 'landscape' : 'portrait',
      },
      ...(input.idle === undefined ? {} : { idle: input.idle }),
      root,
      nodeCount: input.searched,
      truncated: false,
    },
    entries,
  };
  const matches = input.matches.flatMap((index) => {
    const entry = byIndex[index];
    return entry === undefined ? [] : [entry];
  });
  return { built, matches };
}
