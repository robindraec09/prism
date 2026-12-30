import { readFileSync, readdirSync } from 'node:fs';

import { Validator, type Schema } from '@cfworker/json-schema';
import { describe, expect, it } from 'vitest';

import {
  PROTOCOL_RANGE,
  negotiateProtocol,
  type CallOptions,
  type CookieFilter,
  type ProtocolRange,
  type SessionCookie,
} from '../index.js';

/**
 * Validates the worked examples of protocol.md §12 and the conformance
 * fixtures against protocol.schema.json (JSON Schema 2020-12), so the note,
 * the schema and the fixtures cannot drift apart. protocol-sync.test.ts keeps
 * the TypeScript constants in step with the schema.
 */

interface ProtocolSchema extends Schema {
  readonly $defs: Record<string, Schema>;
}

const docsDir = new URL('../../../../docs/design/', import.meta.url);
const fixturesDir = new URL('protocol-fixtures/', docsDir);
const schema = JSON.parse(
  readFileSync(new URL('protocol.schema.json', docsDir), 'utf8'),
) as ProtocolSchema;
const protocolMd = readFileSync(new URL('protocol.md', docsDir), 'utf8');

/** Validation errors of `value` against the whole schema, or against one of its `$defs`. */
function problems(value: unknown, def?: string): string[] {
  let target: Schema = schema;
  if (def !== undefined) {
    if (schema.$defs[def] === undefined)
      throw new Error(`protocol.schema.json has no $defs.${def}.`);
    const { oneOf: _messages, ...rest } = schema;
    target = { ...rest, $ref: `#/$defs/${def}` };
  }
  const result = new Validator(target, '2020-12', false).validate(value);
  return result.errors.map((e) => `${e.instanceLocation}: ${e.error}`);
}

interface Example {
  readonly section: string;
  readonly json: Record<string, unknown>;
}

/** Every ```json block of protocol.md §12, with the number of its `###` section. */
function workedExamples(): Example[] {
  const start = protocolMd.indexOf('## 12. Worked examples');
  const end = protocolMd.indexOf('## 13. Decisions and risks');
  const text = protocolMd.slice(start, end);
  const examples: Example[] = [];
  let section = '';
  for (const part of text.split(/^(?=### 12\.\d+ )/m)) {
    section = /^### (12\.\d+) /.exec(part)?.[1] ?? section;
    for (const block of part.matchAll(/```json\n([\s\S]*?)```/g)) {
      examples.push({ section, json: JSON.parse(block[1] ?? '') as Record<string, unknown> });
    }
  }
  return examples;
}

/** The `$defs` entry each command's `result` must match. */
const resultDefs: Readonly<Record<string, string>> = {
  hello: 'HelloResult',
  'tree.get': 'Snapshot',
  'element.find': 'FindResult',
  'action.tap': 'ActionResult',
  'context.list': 'ContextListResult',
  'cookies.get': 'CookiesGetResult',
};

/** Responses whose request is not shown in the note. */
const commandOfResponse: Readonly<Record<string, string>> = { '12.2/r-7': 'tree.get' };

describe('protocol.md worked examples against protocol.schema.json', () => {
  const examples = workedExamples();

  it('finds the examples, including the 1.1 ones', () => {
    expect(new Set(examples.map((e) => e.section))).toEqual(
      new Set(['12.1', '12.2', '12.3', '12.4', '12.5', '12.6', '12.7', '12.8']),
    );
  });

  it.each(examples.map((e, i) => [`${e.section} #${i}`, e] as const))(
    '%s is a valid message, and its result fits the command',
    (_name, example) => {
      const { json, section } = example;
      if (section === '12.3') {
        // §12.3 shows a tree.get result on its own.
        expect(problems(json, 'Snapshot')).toEqual([]);
        return;
      }
      expect(problems(json)).toEqual([]);
      if (json['ok'] !== true) return;
      const id = String(json['id']);
      const request = examples.find((e) => e.json['cmd'] !== undefined && e.json['id'] === id);
      const cmd =
        (request?.json['cmd'] as string | undefined) ?? commandOfResponse[`${section}/${id}`];
      expect(cmd, `no request for response ${id} in §${section}`).toBeDefined();
      const def = resultDefs[cmd ?? ''];
      if (def !== undefined) expect(problems(json['result'], def)).toEqual([]);
    },
  );

  it('rejects messages that break the 1.1 rules, so the checks above are not vacuous', () => {
    const cookie = { name: 'sid', value: 'v', domain: 'shop.example.com' };
    const set = (params: Record<string, unknown>) => ({
      v: '1.1',
      id: 'h-1',
      cmd: 'cookies.set',
      params,
    });
    expect(problems(set({ context: 'web:9A3F', cookies: [cookie] }))).toEqual([]);
    expect(problems(set({ context: 'web:9A3F', cookies: [] }))).not.toEqual([]);
    expect(problems(set({ context: 'native', cookies: [cookie] }))).not.toEqual([]);
    expect(
      problems(set({ context: 'web:9A3F', cookies: [{ name: 'sid', value: 'v' }] })),
    ).not.toEqual([]);
    expect(
      problems({ v: '1.1', id: 'r-1', cmd: 'context.list', params: {} }),
      'context.list goes to the agent, so it needs a session',
    ).not.toEqual([]);
    expect(
      problems({ cookies: [{ ...cookie, path: '/' }] }, 'CookiesGetResult'),
      'cookies.get results always carry hostOnly',
    ).not.toEqual([]);
    expect(
      problems({ snapshotId: 'k7q2xm4p.s-1', webviews: [{ nodeId: 'n1' }] }, 'ContextListResult'),
    ).not.toEqual([]);
    expect(problems({ captureAttempts: 0 }, 'Snapshot')).toContain(
      '#/captureAttempts: 0 is less than 1.',
    );
  });

  it('§12.8: a 1.1 host and a 1.0 agent select 1.0, and the agent answers in it', () => {
    const hello = examples.filter((e) => e.section === '12.8');
    const request = hello[0]?.json as { v: string; params: { protocol: ProtocolRange } };
    const response = hello[1]?.json as {
      v: string;
      result: { protocol: ProtocolRange & { selected: string } };
    };
    expect(request.v).toBe(PROTOCOL_RANGE.max);
    expect(request.params.protocol).toEqual(PROTOCOL_RANGE);
    const agent = { min: response.result.protocol.min, max: response.result.protocol.max };
    expect(agent).toEqual({ min: '1.0', max: '1.0' });
    expect(negotiateProtocol(request.params.protocol, agent)).toBe('1.0');
    expect(response.result.protocol.selected).toBe('1.0');
    expect(response.v).toBe('1.0');
  });
});

describe('protocol.schema.json cookie definitions', () => {
  it('Cookie has exactly the fields of SessionCookie', () => {
    const fields = {
      name: true,
      value: true,
      domain: true,
      hostOnly: true,
      path: true,
      expires: true,
      secure: true,
      httpOnly: true,
      sameSite: true,
    } satisfies Record<keyof SessionCookie, true>;
    const def = schema.$defs['Cookie'] as { properties: object };
    expect(Object.keys(def.properties).sort()).toEqual(Object.keys(fields).sort());
  });

  it('CookieFilterParams has the fields of CookieFilter, plus the context', () => {
    const fields = {
      urls: true,
      domain: true,
      name: true,
    } satisfies Record<Exclude<keyof CookieFilter, keyof CallOptions>, true>;
    const def = schema.$defs['CookieFilterParams'] as { properties: object };
    expect(Object.keys(def.properties).sort()).toEqual(['context', ...Object.keys(fields)].sort());
  });
});

describe('protocol-fixtures against protocol.schema.json', () => {
  const files = readdirSync(fixturesDir)
    .filter((name) => name.endsWith('.json'))
    .sort();

  it.each(files)('%s: the snapshot and every locator are valid', (file) => {
    const fixture = JSON.parse(readFileSync(new URL(file, fixturesDir), 'utf8')) as {
      snapshot: unknown;
      cases: { name: string; locator: unknown }[];
    };
    expect(problems(fixture.snapshot, 'Snapshot')).toEqual([]);
    for (const c of fixture.cases) {
      expect(problems(c.locator, 'Locator'), c.name).toEqual([]);
    }
  });
});
