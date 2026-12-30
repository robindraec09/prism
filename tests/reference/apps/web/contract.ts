/**
 * Reads the `data-testid` contract from README.md: per page, the test IDs its table lists and
 * when each is there. Used by the contract and browser tests.
 */
import { readFileSync } from 'node:fs';

/** One row of a page's table. */
export interface ContractId {
  /** The test ID; `{n}` or `{id}` stands for a number. */
  readonly id: string;
  /** `yes` (rendered on load), `hidden`, `empty` (in the document, not rendered) or `later`. */
  readonly onLoad: string;
}

/** Page path (`frames/level-2.html`) to its listed IDs, in README order. */
export function readContract(
  readme = readFileSync(new URL('./README.md', import.meta.url), 'utf8'),
): Map<string, ContractId[]> {
  const contract = new Map<string, ContractId[]>();
  let page: string | undefined;
  for (const line of readme.split('\n')) {
    const heading = /^### `([^`]+\.html)`$/.exec(line);
    if (heading !== null) {
      page = heading[1] ?? '';
      contract.set(page, []);
      continue;
    }
    if (line.startsWith('#')) page = undefined;
    if (page === undefined) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    const id = /^`([^`]+)`$/.exec(cells[1] ?? '')?.[1];
    // A table row: | `id` | element | on load |
    if (id !== undefined && cells.length === 5) {
      contract.get(page)?.push({ id, onLoad: cells[3] ?? '' });
    }
  }
  return contract;
}

/** A concrete ID for a listed one: `{n}` and `{id}` become `1`. */
export function sampleId(id: string): string {
  return id.replace(/\{(?:n|id)\}/g, '1');
}
