/**
 * The README's `data-testid` contract against the pages, both ways, and the offline rule: no
 * file of the app names a URL on another host.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readContract, sampleId } from './contract.js';
import { PUBLIC_DIR, startReferenceWebApp, type ReferenceWebApp } from './server.mjs';

const files = readdirSync(PUBLIC_DIR, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => relative(PUBLIC_DIR, join(entry.parentPath, entry.name)).split(sep).join('/'))
  .sort();
const pages = files.filter((file) => file.endsWith('.html'));
const contract = readContract();

/** Escapes a string for use in a RegExp. */
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Test IDs a page's source gives elements: `data-testid="…"` attributes (in markup and in script
 * strings) and `dataset.testid = …` assignments. A template literal gives a pattern
 * (`order-${order.id}` → /^order-.+$/); an ID that is only a placeholder (`${id}`, in
 * `querySelector` helpers) says nothing and is dropped.
 */
function sourceIds(source: string): RegExp[] {
  const values: string[] = [];
  for (const match of source.matchAll(/data-testid="([^"]+)"/g)) values.push(match[1] ?? '');
  for (const match of source.matchAll(/dataset\.testid = ([^;\n]+)/g)) {
    for (const literal of (match[1] ?? '').matchAll(/'([^']+)'|`([^`]+)`/g)) {
      values.push(literal[1] ?? literal[2] ?? '');
    }
  }
  return [...new Set(values)]
    .filter((value) => !/^\$\{[^}]+\}$/.test(value))
    .map(
      (value) =>
        new RegExp(
          `^${value
            .split(/\$\{[^}]+\}/)
            .map(escape)
            .join('.+')}$`,
        ),
    );
}

describe('data-testid contract (README.md)', () => {
  it('documents every page, and nothing else', () => {
    expect([...contract.keys()].sort()).toEqual(pages);
  });

  it('marks every ID yes, hidden, empty or later', () => {
    for (const [page, ids] of contract) {
      for (const { id, onLoad } of ids) {
        expect(['yes', 'hidden', 'empty', 'later'], `${page} ${id}`).toContain(onLoad);
      }
      const names = ids.map(({ id }) => id);
      expect(new Set(names).size, `${page} lists an ID twice`).toBe(names.length);
    }
  });

  for (const page of pages) {
    describe(page, () => {
      const source = readFileSync(join(PUBLIC_DIR, page), 'utf8');
      const patterns = sourceIds(source);
      const documented = contract.get(page) ?? [];

      it('gives every listed ID to an element', () => {
        const missing = documented
          .map(({ id }) => id)
          .filter((id) => {
            const sample = sampleId(id);
            // A literal in the page, a pattern the page fills in, or a string the page passes on
            // (cell('order-item', …)).
            return !patterns.some((p) => p.test(sample)) && !source.includes(`'${id}'`);
          });
        expect(missing, `listed in the README but not in ${page}`).toEqual([]);
      });

      it('lists every ID the page uses', () => {
        const samples = documented.map(({ id }) => sampleId(id));
        const undocumented = patterns.filter((p) => !samples.some((sample) => p.test(sample)));
        expect(
          undocumented.map((p) => p.source),
          `in ${page} but not in the README`,
        ).toEqual([]);
      });
    });
  }
});

describe('offline', () => {
  it('names no URL on another host in any file', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(join(PUBLIC_DIR, file), 'utf8');
      // Absolute URLs, and protocol-relative ones in attributes, strings and CSS url().
      for (const match of text.matchAll(/https?:\/\/[^\s"'`)<>]*|["'`(=]\s*\/\/[^\s"'`)<>]+/gi)) {
        offenders.push(`${file}: ${match[0]}`);
      }
      // CSS imports and web fonts would go out too.
      for (const match of text.matchAll(/@import|@font-face/g))
        offenders.push(`${file}: ${match[0]}`);
    }
    expect(offenders).toEqual([]);
  });

  describe('every local reference resolves', () => {
    let app: ReferenceWebApp;
    beforeAll(async () => {
      app = await startReferenceWebApp();
    });
    afterAll(async () => {
      await app.close();
    });

    it('serves each src, href and action of every page', async () => {
      const broken: string[] = [];
      for (const page of pages) {
        const html = readFileSync(join(PUBLIC_DIR, page), 'utf8');
        for (const match of html.matchAll(/\b(?:src|href|action)="([^"]+)"/g)) {
          const target = new URL(match[1] ?? '', `${app.originA}/${page}`);
          expect(target.origin, `${page}: ${match[1]}`).toBe(app.originA);
          const response = await fetch(target);
          await response.arrayBuffer();
          if (response.status !== 200) broken.push(`${page}: ${match[1]} (${response.status})`);
        }
      }
      expect(broken).toEqual([]);
    });
  });
});
