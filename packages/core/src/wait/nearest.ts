import type { DriverSession } from '../driver/driver.js';
import type { Locator, ResolvedLocator } from '../driver/locator.js';
import { isRegexTextMatch } from '../driver/locator.js';
import type { MatchedNode, UiNode, UiSnapshot } from '../driver/tree.js';
import { platformBranchFor, resolvePlatform } from '../locator/platform.js';
import { foldCase, normaliseText } from '../locator/text.js';

/**
 * A node that looks like what a locator asked for, with a similarity score
 * between 0 and 1. Same shape as `details.nearest` in a wire
 * `element-not-found` (protocol.md §12.5).
 *
 * @example
 * ```ts
 * import type { NearestCandidate } from '@prismtest/core';
 *
 * const c: NearestCandidate = {
 *   snapshotId: 'k7q2xm4p.s-5', nodeId: 'n5', role: 'button', name: 'Sign in', testId: null, score: 0.71,
 * };
 * ```
 */
export interface NearestCandidate {
  readonly snapshotId: string;
  readonly nodeId: string;
  readonly role: string;
  readonly name: string | null;
  readonly testId: string | null;
  readonly score: number;
}

interface Wanted {
  readonly roles: string[];
  readonly strings: string[];
}

function collect(locator: ResolvedLocator, into: Wanted): void {
  switch (locator.kind) {
    case 'role':
      into.roles.push(locator.role);
      if (locator.name !== undefined && !isRegexTextMatch(locator.name)) {
        into.strings.push(locator.name.text);
      }
      break;
    case 'text':
    case 'label':
      if (!isRegexTextMatch(locator)) into.strings.push(locator.text);
      break;
    case 'testId':
      into.strings.push(locator.value.replace(/^.*:id\//, ''));
      break;
    case 'and':
    case 'or':
      for (const operand of locator.of) collect(operand, into);
      break;
    case 'within':
      collect(locator.target, into);
      break;
    default:
      break;
  }
}

function fold(value: string): string {
  return foldCase(normaliseText(value));
}

function levenshtein(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + cost,
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

/** Similarity of two folded strings: 1 equal, containment scores high, else edit distance. */
function similarity(a: string, b: string): number {
  if (a === '' || b === '') return 0;
  if (a === b) return 1;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (long.includes(short)) return 0.6 + 0.4 * (short.length / long.length);
  // Edit distance on long text is costly and meaningless; containment above covers it.
  if (short.length * long.length > 40_000) return 0;
  return 1 - levenshtein(a, b) / long.length;
}

function score(node: UiNodeLike, wanted: Wanted): number {
  const fields = [node.name, node.text, node.testId?.replace(/^.*:id\//, '') ?? null].filter(
    (v): v is string => v !== null && v !== '',
  );
  let best = 0;
  for (const s of wanted.strings) {
    for (const f of fields) best = Math.max(best, similarity(fold(s), fold(f)));
  }
  if (wanted.roles.length === 0) return best;
  const roleOk = wanted.roles.includes(node.role);
  if (wanted.strings.length === 0) return roleOk ? 0.6 : 0;
  return roleOk ? best : best * 0.7;
}

type UiNodeLike = Pick<MatchedNode, 'role' | 'name' | 'text' | 'testId'>;

/** Below this score a node is not worth suggesting. */
const MIN_SCORE = 0.5;

/**
 * Ranks the nodes of a snapshot by how much they look like what `locator`
 * asked for, for the "did you mean" part of an `element-not-found` message.
 * Uses the locator's literal strings (role names, text, labels, test IDs;
 * regexes are ignored) and its roles. Never throws.
 *
 * @param snapshot - The snapshot to search.
 * @param locator - The locator that matched nothing.
 * @param max - How many candidates to return at most. Default 3.
 * @returns Candidates with score >= 0.5, best first.
 *
 * @example
 * ```ts
 * import { by, nearestCandidates, type UiSnapshot } from '@prismtest/core';
 *
 * declare const snapshot: UiSnapshot;
 * nearestCandidates(snapshot, by.role('button', { name: 'Log in' }));
 * // [{ nodeId: 'n5', role: 'button', name: 'Sign in', score: 0.71, … }]
 * ```
 */
export function nearestCandidates(
  snapshot: UiSnapshot,
  locator: Locator,
  max = 3,
): NearestCandidate[] {
  let resolved: ResolvedLocator;
  try {
    const branch =
      snapshot.platform === 'web' ? 'web' : platformBranchFor('native', snapshot.platform);
    resolved = resolvePlatform(locator, branch);
  } catch {
    return [];
  }
  const wanted: Wanted = { roles: [], strings: [] };
  collect(resolved, wanted);
  if (wanted.roles.length === 0 && wanted.strings.length === 0) return [];
  const out: NearestCandidate[] = [];
  const walk = (node: UiNode): void => {
    const s = score(node, wanted);
    if (s >= MIN_SCORE && !node.webContent) {
      out.push({
        snapshotId: snapshot.snapshotId,
        nodeId: node.id,
        role: node.role,
        name: node.name,
        testId: node.testId,
        score: Math.round(s * 100) / 100,
      });
    }
    node.children.forEach(walk);
  };
  walk(snapshot.root);
  return out.sort((a, b) => b.score - a.score).slice(0, max);
}

/**
 * Takes a fresh snapshot and ranks it with {@link nearestCandidates}. Used
 * once, when auto-wait gives up; any failure gives no candidates.
 */
export async function nearestInSession(
  session: DriverSession,
  locator: Locator,
  signal: AbortSignal | undefined,
): Promise<NearestCandidate[]> {
  if (signal?.aborted === true) return [];
  try {
    const snapshot = await session.tree({
      timeoutMs: 2_000,
      ...(signal === undefined ? {} : { signal }),
    });
    return nearestCandidates(snapshot, locator);
  } catch {
    return [];
  }
}

/**
 * Short description of a node for messages: role plus the first of name,
 * text or test ID, for example `button "Sign in"`. A password field's text
 * is never shown.
 */
export function describeNode(node: UiNodeLike & { readonly password?: boolean }): string {
  const label = node.name ?? (node.password === true ? null : node.text) ?? node.testId;
  return label === null ? node.role : `${node.role} ${JSON.stringify(label)}`;
}
