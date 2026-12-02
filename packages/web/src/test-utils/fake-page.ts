import { FIND_CHAIN_SOURCE, FIND_SOURCE, FIND_TEXT_SOURCE } from '../page-scripts.js';
import {
  buildSnapshot,
  isNameFromContent,
  type BuiltSnapshot,
  type CdpAxNode,
  type CdpCaptureSnapshot,
  type NodeEntry,
} from '../tree.js';

/** A `Runtime.callFunctionOn` / `Runtime.getProperties` answer. */
type Answer = Record<string, unknown>;

/**
 * The page side of `find` for unit tests: answers `FIND_SOURCE`, `FIND_CHAIN_SOURCE` and
 * `FIND_TEXT_SOURCE` (and the object handles they return) from a recorded
 * `DOMSnapshot.captureSnapshot` + `Accessibility.getFullAXTree` pair, the same capture
 * `tree()` is built from in the tests. Structure (order, paths, counts) comes from the full
 * snapshot of the capture; DOM facts (attributes, layout, values) from the capture itself.
 *
 * Page objects are named `doc` (the document) and `el-<backendNodeId>`, like the other fakes.
 *
 * These unit tests do not run the page scripts themselves (there is no DOM here): they check
 * the driver's side of the protocol (round trips, filters, fallbacks, retries, snapshot
 * assembly) against answers derived from a real recording. The page scripts run only in the
 * real-browser integration tests (`find-partial.integration.test.ts`).
 */
export class FakePage {
  /** Backend node IDs a `css` or `xpath` query returns, in any order. */
  hits: number[] = [];
  /** Backend node IDs whose `DOM.describeNode` reports a closed shadow root. */
  readonly closedShadow = new Set<number>();
  /** Backend node IDs the page walk does not reach (removed, or in a closed shadow tree). */
  readonly unreachable = new Set<number>();
  /** The document has a closed shadow root somewhere (seen by `DOM.describeNode` depth -1). */
  closedRootInDocument = false;
  /**
   * How the next chain calls see the page: `'changed'` (a mutation or a detached candidate,
   * reported by the script) or `'throws'` (the script fails), one entry per call.
   */
  readonly chainChanges: ('changed' | 'throws')[] = [];
  /** Text calls that report a change, before they answer. */
  textChanges = 0;
  readonly built: BuiltSnapshot;
  readonly documentBackendNodeId: number;
  private readonly byBackend = new Map<number, NodeEntry>();
  private readonly domIndex = new Map<number, number>();
  private readonly layoutOf = new Map<number, number>();
  private readonly objects = new Map<string, unknown>();
  private counter = 0;

  constructor(
    private readonly dom: CdpCaptureSnapshot,
    ax: readonly CdpAxNode[],
    private readonly testIdAttribute = 'data-testid',
  ) {
    const built = buildSnapshot({
      dom,
      ax,
      viewport: { width: 800, height: 600, clientWidth: 800, clientHeight: 600, scale: 1 },
      snapshotId: 'fake.s-0',
      capturedAt: new Date(0).toISOString(),
      context: 'web:TARGET1',
      testIdAttribute,
      maxNodes: Number.POSITIVE_INFINITY,
    });
    if (built === undefined) throw new Error('fixture has no document');
    this.built = built;
    for (const entry of built.entries.values()) this.byBackend.set(entry.backendNodeId, entry);
    const doc = dom.documents[0];
    doc?.nodes.backendNodeId?.forEach((id, index) => this.domIndex.set(id, index));
    doc?.layout.nodeIndex.forEach((nodeIndex, layoutIndex) => {
      if (!this.layoutOf.has(nodeIndex)) this.layoutOf.set(nodeIndex, layoutIndex);
    });
    this.documentBackendNodeId = built.entries.get('n0')?.backendNodeId ?? -1;
  }

  /** The full-snapshot entry of a backend node. */
  entry(backendNodeId: number): NodeEntry | undefined {
    return this.byBackend.get(backendNodeId);
  }

  /** Backend node ID of a page object (`doc` or `el-<id>`). */
  backendOf(objectId: string): number {
    return objectId === 'doc' ? this.documentBackendNodeId : Number(objectId.slice(3));
  }

  private objectIdOf(backendNodeId: number): string {
    return backendNodeId === this.documentBackendNodeId ? 'doc' : `el-${String(backendNodeId)}`;
  }

  private store(prefix: string, value: unknown): string {
    const id = `${prefix}-${String(++this.counter)}`;
    this.objects.set(id, value);
    return id;
  }

  /** Answers a find script, or `undefined` for any other function. */
  call(params: Record<string, unknown>): Answer | undefined {
    const source = String(params['functionDeclaration']);
    const args = (params['arguments'] as { value?: unknown }[]).map((a) => a.value);
    const objectId = String(params['objectId']);
    if (source === FIND_SOURCE) return this.find(objectId, args);
    if (source === FIND_CHAIN_SOURCE) return this.chain(objectId, args[0] as number[]);
    if (source === FIND_TEXT_SOURCE) return this.text(objectId, args[0] as number[]);
    return undefined;
  }

  /** Answers `Runtime.getProperties` for a find object, or `undefined` for other objects. */
  properties(objectId: string): Answer | undefined {
    const value = this.objects.get(objectId);
    if (value === undefined) return undefined;
    if (objectId.startsWith('find-')) {
      const found = value as { facts: string; cands: string };
      return {
        result: [
          { name: 'facts', value: { type: 'string', value: found.facts } },
          { name: 'cands', value: { objectId: found.cands } },
        ],
      };
    }
    const list = value as { items: number[]; extra?: Record<string, unknown> };
    return {
      result: [
        ...list.items.map((id, i) => ({
          name: String(i),
          value: { objectId: this.objectIdOf(id) },
        })),
        { name: 'length', value: { value: list.items.length } },
        ...Object.entries(list.extra ?? {}).map(([name, v]) => ({ name, value: { value: v } })),
      ],
    };
  }

  /** Answers `DOM.describeNode` for a page object (the whole DOM for `depth: -1`). */
  describe(objectId: string, depth = 0): Answer {
    const backendNodeId = this.backendOf(objectId);
    return {
      node: {
        backendNodeId,
        ...(depth === -1
          ? {
              children: [
                {
                  backendNodeId: 9998,
                  ...(this.closedRootInDocument
                    ? { shadowRoots: [{ backendNodeId: 9999, shadowRootType: 'closed' }] }
                    : {}),
                },
              ],
            }
          : {}),
        ...(this.closedShadow.has(backendNodeId)
          ? { shadowRoots: [{ backendNodeId: 9999, shadowRootType: 'closed' }] }
          : {}),
      },
    };
  }

  private order(entry: NodeEntry): number {
    return Number(entry.node.id.slice(1));
  }

  private isBelow(entry: NodeEntry, ancestor: NodeEntry): boolean {
    for (let id = entry.parentId; id !== undefined; id = this.built.entries.get(id)?.parentId) {
      if (id === ancestor.node.id) return true;
    }
    return false;
  }

  private domFacts(entry: NodeEntry): Record<string, unknown> {
    const doc = this.dom.documents[0];
    const index = this.domIndex.get(entry.backendNodeId) ?? -1;
    const str = (i: number | undefined) =>
      i === undefined || i < 0 ? '' : (this.dom.strings[i] ?? '');
    const flat = doc?.nodes.attributes?.[index] ?? [];
    const attrs = new Map<string, string>();
    for (let k = 0; k + 1 < flat.length; k += 2)
      attrs.set(str(flat[k]).toLowerCase(), str(flat[k + 1]));
    const layoutIndex = this.layoutOf.get(index);
    const inputValue = doc?.nodes.inputValue;
    const at = inputValue?.index.indexOf(index) ?? -1;
    const type = (attrs.get('type') ?? '').toLowerCase();
    const { node } = entry;
    return {
      t: node.nativeType,
      a: [...attrs],
      b: [node.bounds.x, node.bounds.y, node.bounds.width, node.bounds.height],
      r: layoutIndex !== undefined,
      vis: layoutIndex === undefined ? '' : str(doc?.layout.styles[layoutIndex]?.[0]),
      ad: attrs.get('aria-disabled') === 'true',
      da: attrs.has('disabled'),
      iv: type === 'password' || at < 0 ? '' : str(inputValue?.value[at]),
      ck: doc?.nodes.inputChecked?.index.includes(index) === true,
      os: doc?.nodes.optionSelected?.index.includes(index) === true,
      sc: node.scrollable,
    };
  }

  private find(objectId: string, args: unknown[]): Answer {
    const [kind, query, , scoped] = args as [string, string, string, boolean];
    const scope = scoped === true ? this.byBackend.get(this.backendOf(objectId)) : undefined;
    const scopeFound =
      scoped !== true || (scope !== undefined && !this.unreachable.has(scope.backendNodeId));
    let cands: NodeEntry[] =
      kind === 'testId'
        ? [...this.built.entries.values()].filter((e) => query !== '' && e.node.testId === query)
        : this.hits.flatMap((id) => {
            const entry = this.byBackend.get(id);
            return entry === undefined ? [] : [entry];
          });
    cands = cands.filter((e) => !this.unreachable.has(e.backendNodeId));
    if (scope !== undefined) cands = cands.filter((e) => this.isBelow(e, scope));
    cands.sort((a, b) => this.order(a) - this.order(b));
    const facts = {
      searched: this.built.snapshot.nodeCount,
      scopeFound,
      cands: cands.map((e) =>
        e.backendNodeId === this.documentBackendNodeId ? { d: 1 } : this.domFacts(e),
      ),
    };
    const items = cands.map((e) => e.backendNodeId);
    const candsId = this.store('cands', { items });
    return {
      result: {
        type: 'object',
        objectId: this.store('find', { facts: JSON.stringify(facts), cands: candsId, items }),
      },
    };
  }

  private chain(objectId: string, selected: number[]): Answer {
    const change = this.chainChanges.shift();
    if (change === 'throws') {
      return {
        result: { type: 'object' },
        exceptionDetails: {
          exception: {
            description: "TypeError: Cannot read properties of null (reading 'nodeType')",
          },
        },
      };
    }
    if (change === 'changed') {
      return {
        result: {
          type: 'object',
          objectId: this.store('chain', { items: [], extra: { changed: true } }),
        },
      };
    }
    const found = this.objects.get(objectId) as { items: number[] };
    const chain = new Set<NodeEntry>();
    for (const k of selected) {
      let entry = this.byBackend.get(found.items[k] ?? -1);
      while (entry !== undefined && !chain.has(entry)) {
        chain.add(entry);
        entry = entry.parentId === undefined ? undefined : this.built.entries.get(entry.parentId);
      }
    }
    const els = [...chain].sort((a, b) => this.order(a) - this.order(b));
    const index = new Map(els.map((e, i) => [e.node.id, i]));
    const doc = this.dom.documents[0];
    const nodes = els.map((e) =>
      e.parentId === undefined
        ? { d: 1, c: e.childCount, sw: doc?.contentWidth ?? 0, sh: doc?.contentHeight ?? 0 }
        : { p: index.get(e.parentId), i: e.path.at(-1), c: e.childCount, ...this.domFacts(e) },
    );
    const matches = selected.map((k) => {
      const entry = this.byBackend.get(found.items[k] ?? -1);
      return entry === undefined ? -1 : (index.get(entry.node.id) ?? -1);
    });
    const id = this.store('chain', {
      items: els.map((e) => e.backendNodeId),
      extra: { changed: false, chain: els.length, facts: JSON.stringify({ nodes, matches }) },
    });
    return { result: { type: 'object', objectId: id } };
  }

  /**
   * Texts of the recorded snapshot. A flag that asks for the other depth than the recorded
   * role's (name-from-content roles take the whole subtree) answers `WRONG DEPTH`, so tests
   * notice.
   */
  private text(objectId: string, flags: number[]): Answer {
    if (this.textChanges > 0) {
      this.textChanges--;
      return { result: { type: 'object', value: null } };
    }
    const { items } = this.objects.get(objectId) as { items: number[] };
    const texts = flags.map((flag, i) => {
      if (flag < 0) return null;
      const node = this.byBackend.get(items[i] ?? -1)?.node;
      if (node === undefined) return null;
      return (flag === 1) === isNameFromContent(node.role) ? node.text : 'WRONG DEPTH';
    });
    return { result: { type: 'object', value: texts } };
  }
}
