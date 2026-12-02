import { PrismError } from '../driver/errors.js';
import {
  isRegexTextMatch,
  type Locator,
  type LocatorFilter,
  type ResolvedLocator,
  type TextMatch,
} from '../driver/locator.js';
import {
  isWebContext,
  normaliseRole,
  type Ancestor,
  type ContextId,
  type FindResult,
  type MatchedNode,
  type NodeMatch,
  type NodeRef,
  type Platform,
  type UiNode,
  type UiSnapshot,
} from '../driver/tree.js';
import { platformBranchFor, resolvePlatform } from './platform.js';
import { compileTextMatch } from './text.js';

/**
 * Options for {@link findInSnapshot}. Same meaning as the driver's
 * `FindOptions` (protocol `element.find`), plus `context`.
 *
 * @example
 * ```ts
 * import type { SnapshotFindOptions } from '@prismtest/core';
 *
 * const opts: SnapshotFindOptions = { max: 5, ancestors: true, context: 'web:9A3F' };
 * ```
 */
export interface SnapshotFindOptions {
  /**
   * The context to search. Default: the root's kind of context, so a native
   * snapshot searches `native` and a web snapshot searches the page and all
   * its frames (every `web:*` context).
   */
  readonly context?: ContextId;
  /** Search only below this node (its descendants). */
  readonly scope?: NodeRef;
  /** Maximum matches returned. Default 20. `total` still counts them all. */
  readonly max?: number;
  /** Include each match's ancestor chain, root first. */
  readonly ancestors?: boolean;
}

/** One node of the snapshot in pre-order, with what matching needs. */
interface Flat {
  readonly node: UiNode;
  readonly parent: number;
  /** Index among the parent's children. */
  readonly index: number;
  readonly siblingCount: number;
  /** Pre-order index just past the last descendant. */
  end: number;
}

interface Ctx {
  readonly flat: readonly Flat[];
  readonly platform: Platform;
}

function flatten(root: UiNode): Flat[] {
  const flat: Flat[] = [];
  const visit = (node: UiNode, parent: number, index: number, siblingCount: number): void => {
    const self = flat.length;
    const entry: Flat = { node, parent, index, siblingCount, end: 0 };
    flat.push(entry);
    node.children.forEach((child, i) => visit(child, self, i, node.children.length));
    entry.end = flat.length;
  };
  visit(root, -1, 0, 1);
  return flat;
}

function isDescendant(flat: readonly Flat[], ancestor: number, node: number): boolean {
  const a = flat[ancestor];
  return a !== undefined && node > ancestor && node < a.end;
}

/** Sorted indices that lie strictly inside the subtree of any of `roots` (sorted). */
function descendantsOf(
  flat: readonly Flat[],
  roots: readonly number[],
  pool: readonly number[],
): number[] {
  // Mark subtree ranges, then keep pool members inside one.
  let until = -1;
  const inside = new Uint8Array(flat.length);
  for (const r of roots) {
    const end = flat[r]?.end ?? r;
    for (let i = Math.max(r + 1, until); i < end; i++) inside[i] = 1;
    until = Math.max(until, end);
  }
  return pool.filter((i) => inside[i] === 1);
}

function passesFilter(node: UiNode, filter: LocatorFilter | undefined): boolean {
  if (filter === undefined) return true;
  if (filter.visible !== undefined && node.visible !== filter.visible) return false;
  if (filter.enabled !== undefined && node.enabled !== filter.enabled) return false;
  if (filter.onScreen !== undefined && node.onScreen !== filter.onScreen) return false;
  return true;
}

/** Drops matches that have a matching descendant (protocol.md §3.3.1 rule 3). */
function innermost(flat: readonly Flat[], matches: readonly number[]): number[] {
  // Matches are in pre-order, so a match's descendants come right after it.
  return matches.filter((m, i) => {
    const next = matches[i + 1];
    return next === undefined || !isDescendant(flat, m, next);
  });
}

function pickNth(matches: number[], nth: number | undefined): number[] {
  if (nth === undefined) return matches;
  const at = nth >= 0 ? nth : matches.length + nth;
  const picked = matches[at];
  return picked === undefined ? [] : [picked];
}

function matchAll(ctx: Ctx, pool: readonly number[], test: (n: UiNode) => boolean): number[] {
  return pool.filter((i) => test((ctx.flat[i] as Flat).node));
}

function testIdMatches(node: UiNode, value: string, platform: Platform): boolean {
  const id = node.testId;
  if (id === null) return false;
  if (id === value) return true;
  if (platform !== 'android' || node.context !== 'native') return false;
  const at = id.indexOf(':id/');
  return at >= 0 && id.slice(at + 4) === value;
}

/**
 * Tells whether a locator has a `text`/`label` leaf in a matching position:
 * itself, an operand of `and`/`or`, or the `target` of `within` (a `scope`
 * only delimits a region, so it does not count).
 */
function containsText(loc: ResolvedLocator): boolean {
  switch (loc.kind) {
    case 'text':
    case 'label':
      return true;
    case 'and':
    case 'or':
      return loc.of.some(containsText);
    case 'within':
      return containsText(loc.target);
    default:
      return false;
  }
}

/** What a parent passes down while evaluating (locator-engine.md L2, L3, L6). */
interface Env {
  /** `includeWebContent` inherited from an ancestor locator. */
  readonly include: boolean;
  /** An ancestor applies the innermost rule, so this locator must not. */
  readonly defer: boolean;
  /** Leaves only consider these nodes (what the other operands of an enclosing `and` matched). */
  readonly restrict: ReadonlySet<number> | undefined;
}

const topEnv: Env = { include: false, defer: false, restrict: undefined };

function intersect(a: readonly number[], b: readonly number[]): number[] {
  const keep = new Set(b);
  return a.filter((i) => keep.has(i));
}

/**
 * Where matches came from, for the `or` exception (protocol.md §3.3.1 rule
 * 4): `fromText` holds matches of operands that hold a text leaf, and
 * `fromOther` matches of operands that do not. A node can be in both.
 */
interface Provenance {
  readonly fromText: ReadonlySet<number>;
  readonly fromOther: ReadonlySet<number>;
}

/** The matches of one locator, with provenance when it is, or passes on, an `or`'s. */
interface Evaluated {
  readonly matches: number[];
  readonly provenance: Provenance | undefined;
}

/**
 * The provenance of `loc`'s result: its own when it carries one; otherwise
 * every match is text-derived when `loc` holds a text leaf, and other when it
 * does not.
 */
function provenanceOf(loc: ResolvedLocator, result: Evaluated): Provenance {
  if (result.provenance !== undefined) return result.provenance;
  const all = new Set(result.matches);
  return containsText(loc)
    ? { fromText: all, fromOther: new Set() }
    : { fromText: new Set(), fromOther: all };
}

/**
 * Evaluates one locator over `cand` (sorted pre-order indices, webContent
 * nodes included: each leaf drops them unless `includeWebContent` is in
 * effect for it, L6).
 *
 * Innermost rule (L3): applied once, by the *owner*: the outermost locator,
 * in a chain of `and`/`or`/`within`-target links without `nth`, that contains
 * a text leaf (see {@link containsText}). It drops owner matches that have a
 * descendant among the owner's own matches. When the owner's result carries
 * `or` provenance, it drops only text-derived matches that have a
 * text-derived descendant, so matches of non-text operands always survive.
 * Provenance passes through a one-operand `and` (the L5 platform wrapper), a
 * `within` target and a nested `or`, so `or(A, or(B, C))` behaves as
 * `or(A, B, C)`. A locator with `nth` always owns its subtree and ignores
 * `restrict`, because `nth` counts its own matches.
 */
function evaluate(ctx: Ctx, loc: ResolvedLocator, cand: readonly number[], env: Env): Evaluated {
  const include = env.include || loc.includeWebContent === true;
  const ownNth = loc.nth !== undefined;
  const restrict = ownNth ? undefined : env.restrict;
  const hasText = containsText(loc);
  const owns = hasText && (!env.defer || ownNth);
  const child: Env = { include, defer: hasText, restrict };
  const leafPool = (): number[] =>
    cand.filter(
      (i) =>
        (include || !(ctx.flat[i] as Flat).node.webContent) &&
        (restrict === undefined || restrict.has(i)),
    );
  let matched: number[];
  let provenance: Provenance | undefined;

  switch (loc.kind) {
    case 'role': {
      const name = loc.name === undefined ? undefined : compileTextMatch(loc.name);
      matched = matchAll(
        ctx,
        leafPool(),
        (n) => normaliseRole(n.role) === loc.role && (name === undefined || name(n.name)),
      );
      break;
    }
    case 'text': {
      const test = compileTextMatch(loc);
      const pool = leafPool();
      matched = matchAll(ctx, pool, (n) => test(n.text));
      if (matched.length === 0) matched = matchAll(ctx, pool, (n) => test(n.name));
      break;
    }
    case 'label': {
      const test = compileTextMatch(loc);
      matched = matchAll(ctx, leafPool(), (n) => test(n.name));
      break;
    }
    case 'testId':
      matched = matchAll(ctx, leafPool(), (n) => testIdMatches(n, loc.value, ctx.platform));
      break;
    case 'and': {
      const [single] = loc.of;
      if (loc.of.length === 1 && single !== undefined) {
        // A one-operand and (the L5 platform wrapper) is transparent: it keeps
        // its operand's provenance (protocol.md §3.3.1 rule 5).
        const result = evaluate(ctx, single, cand, child);
        matched = result.matches;
        provenance = result.provenance;
        break;
      }
      // Operands without a text leaf (or with their own nth) first; the text
      // operands then decide their text→name fallback among the nodes the
      // others matched (L2). Operand order never matters.
      const textOps = loc.of.filter((op) => containsText(op) && op.nth === undefined);
      const others = loc.of.filter((op) => !textOps.includes(op));
      let base: number[] | undefined;
      for (const op of others) {
        const result = evaluate(ctx, op, cand, child).matches;
        base = base === undefined ? result : intersect(base, result);
      }
      const textEnv: Env = base === undefined ? child : { ...child, restrict: new Set(base) };
      let acc = base;
      for (const op of textOps) {
        const result = evaluate(ctx, op, cand, textEnv).matches;
        acc = acc === undefined ? result : intersect(acc, result);
      }
      matched = acc ?? [];
      break;
    }
    case 'or': {
      // Provenance per operand, taken over from operands that carry their own
      // (nested or, one-operand and, within): only text-derived matches take
      // part in the innermost step (protocol.md §3.3.1 rules 4 and 5).
      const union = new Set<number>();
      const fromText = new Set<number>();
      const fromOther = new Set<number>();
      for (const op of loc.of) {
        const result = evaluate(ctx, op, cand, child);
        const from = provenanceOf(op, result);
        for (const i of result.matches) {
          union.add(i);
          if (from.fromText.has(i)) fromText.add(i);
          if (from.fromOther.has(i)) fromOther.add(i);
        }
      }
      matched = [...union].sort((a, b) => a - b);
      provenance = { fromText, fromOther };
      break;
    }
    case 'within': {
      // The scope is an independent locator: no restriction, no deferral.
      // The target's provenance passes through (protocol.md §3.3.1 rule 5).
      const scopes = evaluate(ctx, loc.scope, cand, { ...topEnv, include }).matches;
      const result = evaluate(ctx, loc.target, descendantsOf(ctx.flat, scopes, cand), child);
      matched = result.matches;
      provenance = result.provenance;
      break;
    }
    default:
      // Rejected before evaluation by nonHostLocatorError.
      throw new PrismError({
        code: 'internal',
        message: `Locator kind "${(loc as { kind: string }).kind}" reached host matching.`,
      });
  }

  matched = matched.filter((i) => passesFilter((ctx.flat[i] as Flat).node, loc.filter));
  if (owns) {
    if (provenance === undefined) {
      matched = innermost(ctx.flat, matched);
    } else {
      // A match from a non-text operand always survives; a text-derived match
      // is dropped only for a text-derived descendant.
      const { fromText, fromOther } = provenance;
      const textMatches = matched.filter((i) => fromText.has(i));
      const keepText = new Set(innermost(ctx.flat, textMatches));
      matched = matched.filter((i) => fromOther.has(i) || keepText.has(i));
    }
  }
  return { matches: pickNth(matched, loc.nth), provenance };
}

/**
 * Tells whether any locator in the tree sets `includeWebContent`.
 *
 * @internal
 */
export function wantsWebContent(locator: ResolvedLocator): boolean {
  if (locator.includeWebContent === true) return true;
  switch (locator.kind) {
    case 'and':
    case 'or':
      return locator.of.some(wantsWebContent);
    case 'within':
      return wantsWebContent(locator.scope) || wantsWebContent(locator.target);
    default:
      return false;
  }
}

/**
 * Tells whether core can resolve a locator on a snapshot, which is true when
 * it contains no `css`, `xpath` or `native` kind at any depth. Those need the
 * browser (`css`, web `xpath`), host-side XPath (not in v0), or the agent.
 *
 * @param locator - A locator with platform overrides already resolved.
 * @returns `true` if {@link findInSnapshot} can match it.
 *
 * @example
 * ```ts
 * import { by, isHostResolvable } from '@prismtest/core';
 *
 * isHostResolvable(by.text('OK')); // true
 * isHostResolvable(by.css('button')); // false: the browser evaluates CSS
 * ```
 */
export function isHostResolvable(locator: ResolvedLocator): boolean {
  return firstNonHostKind(locator) === undefined;
}

function firstNonHostKind(locator: ResolvedLocator): ResolvedLocator | undefined {
  switch (locator.kind) {
    case 'css':
    case 'xpath':
    case 'native':
      return locator;
    case 'and':
    case 'or':
      for (const op of locator.of) {
        const found = firstNonHostKind(op);
        if (found !== undefined) return found;
      }
      return undefined;
    case 'within':
      return firstNonHostKind(locator.scope) ?? firstNonHostKind(locator.target);
    default:
      return undefined;
  }
}

/**
 * Builds the `unsupported` error for a locator that cannot be resolved where
 * it was asked to be, or returns `undefined` when it can. `web` tells
 * whether a web context is being searched.
 *
 * @internal
 */
export function nonHostLocatorError(
  locator: ResolvedLocator,
  web: boolean,
  where: 'snapshot' | 'session',
): PrismError | undefined {
  const bad = firstNonHostKind(locator);
  return bad === undefined ? undefined : unresolvableError(locator, bad, web, where);
}

/**
 * Locator leaves that no driver can resolve in a native context: `css`
 * (browser only) and `xpath` (host-side projection, not implemented yet).
 * Returns the first one, or `undefined`.
 *
 * @internal
 */
export function firstNativeUnresolvable(locator: ResolvedLocator): ResolvedLocator | undefined {
  switch (locator.kind) {
    case 'css':
    case 'xpath':
      return locator;
    case 'and':
    case 'or':
      for (const op of locator.of) {
        const found = firstNativeUnresolvable(op);
        if (found !== undefined) return found;
      }
      return undefined;
    case 'within':
      return firstNativeUnresolvable(locator.scope) ?? firstNativeUnresolvable(locator.target);
    default:
      return undefined;
  }
}

/**
 * Builds the `unsupported` error for leaf `bad` of `locator`.
 *
 * @internal
 */
export function unresolvableError(
  locator: ResolvedLocator,
  bad: ResolvedLocator,
  web: boolean,
  where: 'snapshot' | 'session',
): PrismError {
  const shown = describeLocator(bad);
  const details = { locator, unsupported: bad };
  if (bad.kind === 'css' && !web) {
    return new PrismError({
      code: 'unsupported',
      message:
        `${shown} only works in web contexts (browser pages and WebViews), but the native context is being searched. ` +
        `Use a cross-platform locator (by.role, by.text, by.testId) or by.platform({ web: by.css(…), default: … }).`,
      details,
    });
  }
  if (bad.kind === 'native') {
    return new PrismError({
      code: 'unsupported',
      message:
        `${shown} is a native query that only the on-device agent can resolve, and ${where === 'snapshot' ? 'snapshot matching runs on the host' : 'this driver did not resolve it'}. ` +
        `Use a cross-platform locator (by.role, by.text, by.testId) or a driver that advertises locator.native.${bad.engine}.`,
      details,
    });
  }
  if (bad.kind === 'xpath' && !web) {
    return new PrismError({
      code: 'unsupported',
      message:
        `${shown}: XPath on native trees is not implemented yet (host-side XML projection, protocol.md §3.5). ` +
        `Use by.role, by.text or by.testId for now.`,
      details,
    });
  }
  return new PrismError({
    code: 'unsupported',
    message:
      where === 'snapshot'
        ? `${shown} is evaluated by the browser on the DOM, not on a UI snapshot (the normalised tree has no DOM). ` +
          `Resolve it through the web driver's find() (findElements does this), or use by.role, by.text or by.testId.`
        : `${shown} is evaluated by the browser, but this driver does not implement find() for it. ` +
          `Use a web driver with find() support, or use by.role, by.text or by.testId.`,
    details,
  });
}

function toMatchedNode(node: UiNode): MatchedNode {
  const { children, ...rest } = node;
  return { ...rest, childCount: children.length };
}

function toNodeMatch(flat: readonly Flat[], index: number, withAncestors: boolean): NodeMatch {
  const self = flat[index] as Flat;
  const chain: Flat[] = [];
  for (let p = self.parent; p >= 0; p = (flat[p] as Flat).parent) chain.unshift(flat[p] as Flat);
  // The root has an empty path; below it, one child index per level.
  const path = self.parent < 0 ? [] : [...chain.slice(1), self].map((f) => f.index);
  const match: NodeMatch = {
    node: toMatchedNode(self.node),
    path,
    siblingCount: self.siblingCount,
  };
  if (!withAncestors) return match;
  const ancestors: Ancestor[] = chain.map((f) => ({
    role: f.node.role,
    nativeType: f.node.nativeType,
    testId: f.node.testId,
    name: f.node.name,
    index: f.index,
  }));
  return { ...match, ancestors };
}

/**
 * Resolves a locator on a snapshot: the canonical, host-side implementation
 * of protocol.md §3.3 that agents' `element.find` must agree with.
 *
 * 1. Platform overrides pick their branch for the searched context (CORE-3).
 * 2. Candidates are the context's nodes in document order, without native
 *    `webContent` nodes unless the locator sets `includeWebContent`.
 * 3. Each locator matches by kind, then drops nodes failing `filter`, then
 *    keeps the innermost matches when it holds a `text`/`label` leaf, then
 *    applies `nth`. Inside `and`/`or`/`within`, the innermost rule is applied
 *    once by the outermost combinator, and `text` operands of `and` decide
 *    their text→name fallback among the other operands' matches
 *    (protocol.md §3.3.1 and §3.3.2, revision 5; locator-engine.md L2, L3).
 *
 * Returns an empty result (`total: 0`) when nothing matches, including an
 * out-of-range `nth`: deciding whether that is an error, and retrying, is
 * auto-wait's job.
 *
 * @param snapshot - A snapshot from `session.tree()`.
 * @param locator - Any locator, as built by `by.*`.
 * @param options - Context, scope, `max`, `ancestors`.
 * @returns Matches in document order (at most `max`), with `total`, `searched`
 *   and `truncated`.
 * @throws PrismError `unsupported` for `css`, `xpath` and `native` locators
 *   (the browser or agent must resolve them) and for a `platform` locator
 *   with no branch for the context; `invalid-request` for a bad `max` or
 *   regex; `stale-snapshot` / `stale-node` when `scope` does not belong to
 *   this snapshot.
 *
 * @example
 * ```ts
 * import { by, findInSnapshot, type DriverSession } from '@prismtest/core';
 *
 * declare const session: DriverSession;
 * const snapshot = await session.tree();
 * const result = findInSnapshot(snapshot, by.role('button', { name: 'Sign in' }));
 * if (result.total === 1) {
 *   const [{ node }] = result.matches;
 *   await session.tap({ node: { snapshotId: result.snapshotId, nodeId: node.id } });
 * }
 * ```
 */
export function findInSnapshot(
  snapshot: UiSnapshot,
  locator: Locator,
  options: SnapshotFindOptions = {},
): FindResult {
  const max = options.max ?? 20;
  if (!Number.isInteger(max) || max < 1) {
    throw new PrismError({
      code: 'invalid-request',
      message: `max must be a positive integer; got ${String(max)}.`,
      details: { max },
    });
  }
  const context = options.context ?? snapshot.root.context;
  const web = isWebContext(context);
  const resolved = resolvePlatform(locator, platformBranchFor(context, snapshot.platform));
  const error = nonHostLocatorError(resolved, web, 'snapshot');
  if (error !== undefined) throw error;

  const flat = flatten(snapshot.root);
  const inContext =
    options.context === undefined
      ? (n: UiNode) => isWebContext(n.context) === web
      : (n: UiNode) => n.context === options.context;
  let cand = flat.flatMap((f, i) => (inContext(f.node) ? [i] : []));

  if (options.scope !== undefined) {
    const { snapshotId, nodeId } = options.scope;
    if (snapshotId !== snapshot.snapshotId) {
      throw new PrismError({
        code: 'stale-snapshot',
        message: `scope refers to snapshot ${snapshotId}, but the search runs on snapshot ${snapshot.snapshotId}. Find the scope node again in the current snapshot.`,
        details: { scope: options.scope, snapshotId: snapshot.snapshotId },
      });
    }
    const at = flat.findIndex((f) => f.node.id === nodeId);
    if (at < 0) {
      throw new PrismError({
        code: 'stale-node',
        message: `scope node ${nodeId} is not in snapshot ${snapshot.snapshotId}. Find the scope node again.`,
        details: { scope: options.scope },
      });
    }
    cand = descendantsOf(flat, [at], cand);
  }

  const ctx: Ctx = { flat, platform: snapshot.platform };
  const matches = evaluate(ctx, resolved, cand, topEnv).matches;
  const searched = wantsWebContent(resolved)
    ? cand.length
    : cand.filter((i) => !(flat[i] as Flat).node.webContent).length;
  return {
    snapshotId: snapshot.snapshotId,
    matches: matches.slice(0, max).map((i) => toNodeMatch(flat, i, options.ancestors === true)),
    total: matches.length,
    truncated: snapshot.truncated,
    searched,
    ...(snapshot.idle === undefined ? {} : { idle: snapshot.idle }),
  };
}

function describeText(match: TextMatch): string {
  if (isRegexTextMatch(match)) return `~/${match.regex.source}/${match.regex.flags ?? ''}`;
  return `${match.exact === true ? '=' : '~'}${JSON.stringify(match.text)}`;
}

/**
 * Renders a locator in the short form used in error messages and reports,
 * for example `role=button name~"Sign in"`. `~` means case-insensitive
 * substring (or regex), `=` exact.
 *
 * @param locator - Any locator.
 * @returns A one-line description.
 *
 * @example
 * ```ts
 * import { by, describeLocator } from '@prismtest/core';
 *
 * describeLocator(by.role('button', { name: 'Log in' })); // 'role=button name~"Log in"'
 * describeLocator(by.text('OK', { exact: true, nth: 0 })); // 'text="OK" [nth=0]'
 * ```
 */
export function describeLocator(locator: Locator): string {
  let base: string;
  switch (locator.kind) {
    case 'role':
      base = `role=${locator.role}${locator.name === undefined ? '' : ` name${describeText(locator.name)}`}`;
      break;
    case 'text':
    case 'label':
      base = `${locator.kind}${describeText(locator)}`;
      break;
    case 'testId':
      base = `testId=${JSON.stringify(locator.value)}`;
      break;
    case 'css':
      base = `css=${JSON.stringify(locator.selector)}`;
      break;
    case 'xpath':
      base = `xpath=${JSON.stringify(locator.expr)}`;
      break;
    case 'native':
      base = `native(${locator.engine})=${JSON.stringify(locator.query)}`;
      break;
    case 'and':
    case 'or':
      base = `(${locator.of.map(describeLocator).join(locator.kind === 'and' ? ' & ' : ' | ')})`;
      break;
    case 'within':
      base = `${describeLocator(locator.target)} within ${describeLocator(locator.scope)}`;
      break;
    case 'platform':
      base = `platform{${(['web', 'android', 'ios', 'default'] as const)
        .flatMap((k) => {
          const branch = locator[k];
          return branch === undefined ? [] : [`${k}: ${describeLocator(branch)}`];
        })
        .join(', ')}}`;
      break;
  }
  const extras: string[] = [];
  if (locator.nth !== undefined) extras.push(`nth=${locator.nth}`);
  for (const [key, value] of Object.entries(locator.filter ?? {})) {
    if (value !== undefined) extras.push(value ? key : `!${key}`);
  }
  if (locator.includeWebContent === true) extras.push('includeWebContent');
  return extras.length === 0 ? base : `${base} [${extras.join(', ')}]`;
}
