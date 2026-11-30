import { readFileSync, readdirSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { findInSnapshot, type ContextId, type Locator, type UiSnapshot } from '../index.js';

/**
 * Runs the shared conformance fixtures of docs/design/protocol-fixtures/
 * (protocol.md §3.3, §14 Q13) against `findInSnapshot`, the reference
 * implementation. The Android agent and the iOS runner run the same files.
 * The format is described in docs/design/protocol-fixtures/README.md.
 *
 * No JSON Schema validator is a dependency of the repo (only ajv 6, draft-07,
 * transitively through ESLint), so the fixtures get a structural check
 * instead: every snapshot and node has the fields protocol.schema.json
 * requires, read from the schema itself, and `nodeCount` is right.
 */

interface FixtureCase {
  readonly name: string;
  readonly context?: ContextId;
  readonly locator: Locator;
  readonly expect: {
    readonly matches: readonly string[];
    readonly paths?: readonly (readonly number[])[];
    readonly searched?: number;
  };
}

interface Fixture {
  readonly description: string;
  readonly rules: readonly string[];
  readonly snapshot: UiSnapshot;
  readonly cases: readonly FixtureCase[];
}

interface SchemaDef {
  readonly required?: readonly string[];
  readonly allOf?: readonly { readonly $ref?: string; readonly required?: readonly string[] }[];
}

const docsDir = new URL('../../../../docs/design/', import.meta.url);
const fixturesDir = new URL('protocol-fixtures/', docsDir);
const schemaDefs = (
  JSON.parse(readFileSync(new URL('protocol.schema.json', docsDir), 'utf8')) as {
    $defs: Record<string, SchemaDef>;
  }
).$defs;
const files = readdirSync(fixturesDir)
  .filter((name) => name.endsWith('.json'))
  .sort();

/** Required properties of a schema definition, following `allOf` references. */
function requiredOf(name: string): Set<string> {
  const def = schemaDefs[name];
  if (def === undefined) throw new Error(`protocol.schema.json has no $defs.${name}.`);
  const required = new Set(def.required ?? []);
  for (const part of def.allOf ?? []) {
    const ref = part.$ref?.split('/').pop();
    if (ref !== undefined) for (const key of requiredOf(ref)) required.add(key);
    for (const key of part.required ?? []) required.add(key);
  }
  return required;
}

/** Structural check of a fixture snapshot; returns the problems found. */
function snapshotProblems(snapshot: UiSnapshot): string[] {
  const problems: string[] = [];
  const nodeFields = requiredOf('Node');
  for (const key of requiredOf('Snapshot')) {
    if (!(key in snapshot)) problems.push(`snapshot misses ${key}`);
  }
  let count = 0;
  const ids = new Set<string>();
  const visit = (node: UiSnapshot['root']): void => {
    count++;
    if (ids.has(node.id)) problems.push(`node id ${node.id} is not unique`);
    ids.add(node.id);
    for (const key of nodeFields) {
      if (!(key in node)) problems.push(`node ${node.id} misses ${key}`);
    }
    node.children.forEach(visit);
  };
  visit(snapshot.root);
  if (count !== snapshot.nodeCount) {
    problems.push(`nodeCount is ${snapshot.nodeCount}, but the tree has ${count} nodes`);
  }
  return problems;
}

function load(file: string): Fixture {
  const fixture = JSON.parse(readFileSync(new URL(file, fixturesDir), 'utf8')) as Fixture;
  if (
    typeof fixture.description !== 'string' ||
    !Array.isArray(fixture.rules) ||
    typeof fixture.snapshot?.root !== 'object' ||
    !Array.isArray(fixture.cases) ||
    fixture.cases.length === 0
  ) {
    throw new Error(
      `${file} does not follow docs/design/protocol-fixtures/README.md: it needs description, rules, snapshot and at least one case.`,
    );
  }
  return fixture;
}

describe('protocol conformance fixtures', () => {
  it('finds the fixture files', () => {
    // Guards against a moved directory silently running nothing.
    for (const name of [
      'frames.json',
      'innermost-combinators.json',
      'text-fallback.json',
      'text-operands.json',
      'web-content.json',
    ]) {
      expect(files).toContain(name);
    }
  });

  for (const file of files) {
    const fixture = load(file);

    describe(file, () => {
      it('has a well-formed snapshot and unique case names', () => {
        expect(snapshotProblems(fixture.snapshot)).toEqual([]);
        const names = fixture.cases.map((c) => c.name);
        expect(new Set(names).size).toBe(names.length);
      });

      for (const testCase of fixture.cases) {
        it(testCase.name, () => {
          const result = findInSnapshot(
            fixture.snapshot,
            testCase.locator,
            testCase.context === undefined ? {} : { context: testCase.context },
          );
          const { matches, paths, searched } = testCase.expect;
          expect(result.matches.map((m) => m.node.id)).toEqual([...matches]);
          expect(result.total).toBe(matches.length);
          expect(result.snapshotId).toBe(fixture.snapshot.snapshotId);
          if (paths !== undefined) {
            expect(result.matches.map((m) => [...m.path])).toEqual(paths.map((p) => [...p]));
          }
          if (searched !== undefined) expect(result.searched).toBe(searched);
        });
      }
    });
  }
});
