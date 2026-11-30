import { readFileSync, readdirSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { findInSnapshot, type Locator, type UiSnapshot } from '../index.js';

/**
 * Runs the shared conformance fixtures of docs/design/protocol-fixtures/
 * (protocol.md §3.3, §14 Q13) against `findInSnapshot`, the reference
 * implementation. The Android agent and the iOS runner run the same files.
 * The format is described in docs/design/protocol-fixtures/README.md.
 */

interface FixtureCase {
  readonly name: string;
  readonly locator: Locator;
  readonly expect: { readonly matches: readonly string[] };
}

interface Fixture {
  readonly description: string;
  readonly rules: readonly string[];
  readonly snapshot: UiSnapshot;
  readonly cases: readonly FixtureCase[];
}

const fixturesDir = new URL('../../../../docs/design/protocol-fixtures/', import.meta.url);
const files = readdirSync(fixturesDir)
  .filter((name) => name.endsWith('.json'))
  .sort();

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
    for (const name of ['innermost-combinators.json', 'text-fallback.json', 'text-operands.json']) {
      expect(files).toContain(name);
    }
  });

  for (const file of files) {
    const fixture = load(file);

    describe(file, () => {
      it('has unique case names', () => {
        const names = fixture.cases.map((c) => c.name);
        expect(new Set(names).size).toBe(names.length);
      });

      for (const testCase of fixture.cases) {
        it(testCase.name, () => {
          const result = findInSnapshot(fixture.snapshot, testCase.locator);
          expect(result.matches.map((m) => m.node.id)).toEqual([...testCase.expect.matches]);
          expect(result.total).toBe(testCase.expect.matches.length);
          expect(result.snapshotId).toBe(fixture.snapshot.snapshotId);
        });
      }
    });
  }
});
