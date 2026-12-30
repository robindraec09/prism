# Protocol conformance fixtures

Shared test vectors for locator matching (protocol.md §3.3, §14 Q13, risk R5) and for the strings that are normalised on the wire (§2.2). Every implementation of §3.3 runs all of them and must produce exactly the expected matches:

| Implementation | Runs them in |
| --- | --- |
| `@prismtest/core` `findInSnapshot` (the reference) | `packages/core/src/locator/conformance.test.ts` |
| Android agent `element.find` (with `find.agent`) | To do (`android-engineer`) |
| iOS runner `element.find` (with `find.agent`) | To do (`ios-engineer`) |

## Format

One JSON file per topic. Each file holds one snapshot and the cases that run against it.

```json
{
  "description": "What the file covers, in one or two sentences.",
  "rules": ["3.3.1", "L3"],
  "snapshot": { "snapshotId": "fixturea.s-1", "platform": "android", "root": { "id": "n0", "...": "..." } },
  "cases": [
    {
      "name": "and owns the step over its own matches: the button",
      "locator": { "kind": "and", "of": [{ "kind": "role", "role": "button" }, { "kind": "text", "text": "Sign in" }] },
      "expect": { "matches": ["n3"] }
    }
  ]
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `description` | string | What the file covers |
| `rules` | string[] | protocol.md sections (`3.3.1`) and `locator-engine.md` rule IDs (`L3`) the cases exercise. Informational |
| `snapshot` | Snapshot | A full `tree.get` snapshot in the wire format (protocol.md §2.1, schema `$defs/Snapshot`), so implementations load it with their own protocol model. Every node field is present, as on the wire |
| `cases[].name` | string | Unique within the file; used as the test name |
| `cases[].context` | string, optional | The context to search (a `web:*` ID). Absent: the snapshot's default context (the root's kind: `native`, or every `web:*` context, §3.3 step 1) |
| `cases[].locator` | Locator | A locator in the wire format (§3.1, schema `$defs/Locator`). Never `platform`, `css`, `xpath` or `native`: those are not resolved on a snapshot |
| `cases[].expect.matches` | string[] | IDs of the expected matching nodes, in document order. All of them: no case has more matches than the default `max` (20) |
| `cases[].expect.paths` | number[][], optional | The `path` of each match, in the same order (§10.1; the root's path is `[]`) |
| `cases[].expect.searched` | integer, optional | The result's `searched` (§3.3) |

**Running a case.** Search the case's context with no `scope` and the default `max`. Compare the IDs of the matches, in order, with `expect.matches`; the result's `total` with its length; and, when given, `path` and `searched`.

**Who runs which file.** Core runs every file. Agents run the files whose snapshot has only `native` nodes (`innermost-combinators`, `text-fallback`, `web-content`, `wire-normalisation`); files with `web:*` contexts (`text-operands`, `frames`) are for the host and the web backends.

**Checks on the fixtures themselves.** Core's tests validate every snapshot against `$defs/Snapshot` and every locator against `$defs/Locator` of `protocol.schema.json` (JSON Schema 2020-12, with `@cfworker/json-schema`, a dev dependency of core since P1-02), and check that node IDs are unique and that `nodeCount` is right.

**An empty `matches` list means "no match"** (§3.3). The host API returns an empty result (`total: 0`). An agent's `element.find` answers `element-not-found` instead, and the agent's runner treats that answer as the expected result.

**Text.** The fixtures use ASCII text only, so they do not depend on the Unicode version of the runtime (`locator-engine.md`, case folding). Case-folding and normalisation vectors that need non-ASCII text will name the Unicode version they assume.

## Files

| File | Covers |
| --- | --- |
| [`innermost-combinators.json`](./innermost-combinators.json) | The innermost rule inside `and`, `or` and `within` (L3, §3.3.1), including the `or` exception, an operand with `nth`, provenance through a one-operand `and`, a `within` and a nested `or` (rule 5) but not through a two-operand `and` (`and(X)` differs from `and(X, X)`), and the root path `[]` (L9). Snapshot: protocol.md §12.3 |
| [`text-fallback.json`](./text-fallback.json) | The `text` → `name` fallback decided per pool: under `and`, under `within`, before `filter` (L1, L2, §3.3.2); "no match" and `nth` out of range (L4, §3.3); Android `:id/` (L7) |
| [`text-operands.json`](./text-operands.json) | `and` whose operands are all text leaves, and `or` with a non-text operand, on a web page (L2, L3) |
| [`web-content.json`](./web-content.json) | `includeWebContent` on a leaf, inherited from `and` and `within`, a scope's own flag, and `searched` (L6, §2.8, §3.3), on a hybrid Android snapshot |
| [`wire-normalisation.json`](./wire-normalisation.json) | Only `text` is normalised on the wire; `name` keeps the app's whitespace and matching normalises both sides, also in the `text` → `name` fallback (§2.2, §3.4, `android-agent.md` §3 F2). The snapshot carries `captureAttempts`, `raw.layer` and `raw.webContentPruned` (§2.1, §2.9, F1). Since protocol 1.1 |
| [`frames.json`](./frames.json) | The default search context of a web snapshot (page and frames) versus an explicit `context`, with `path` and `searched` (L8, L9) |

## Adding a case

1. Add it to the file whose snapshot fits, or add a file with a new snapshot (keep snapshots small and realistic for their platform).
2. Run `pnpm test`: core's conformance test runs every file in this directory, so a case core does not satisfy fails the build. If core is wrong, fix core in the same PR; if the protocol is unclear, change protocol.md first.
3. Run `pnpm format` (CI checks the JSON with Prettier).
