import { describe, expect, it } from 'vitest';

import { validateSchema, type JsonSchema } from './schema.js';

const order = {
  type: 'object',
  required: ['id', 'qty'],
  properties: {
    id: { type: 'string', pattern: '^ord_' },
    qty: { type: 'integer', minimum: 1 },
    tags: { type: 'array', items: { enum: ['gift', 'express'] } },
  },
  additionalProperties: false,
} as const satisfies JsonSchema;

describe('validateSchema', () => {
  it('accepts a matching value', () => {
    expect(validateSchema({ id: 'ord_1', qty: 2, tags: ['gift'] }, order)).toEqual({
      valid: true,
      errors: [],
    });
  });

  it('lists the most specific errors with JSON paths, without the wrapper and duplicate noise', () => {
    const result = validateSchema({ id: 'x', qty: 0, tags: ['nope'], extra: 1 }, order);
    expect(result.valid).toBe(false);
    expect(result.errors.map((e) => `${e.path} ${e.keyword}: ${e.message}`)).toEqual([
      '$.id pattern: String does not match pattern.',
      '$.qty minimum: 0 is less than 1.',
      '$.tags[0] enum: Instance does not match any of ["gift","express"].',
      '$ additionalProperties: Property "extra" is not allowed.',
    ]);
    expect(result.errors[0]?.schemaPath).toBe('#/properties/id/pattern');
  });

  it('keeps false-schema failures next to other errors (unevaluatedProperties, false properties, items)', () => {
    const lines = (value: unknown, schema: JsonSchema): string[] =>
      validateSchema(value, schema).errors.map(
        (e) => `${e.path} ${e.keyword} ${e.schemaPath}: ${e.message}`,
      );
    expect(
      lines(
        { id: 1, extra: 'x' },
        { properties: { id: { type: 'string' } }, unevaluatedProperties: false },
      ),
    ).toEqual([
      '$.id type #/properties/id/type: Instance type "number" is invalid. Expected "string".',
      '$ unevaluatedProperties #/unevaluatedProperties: Property "extra" is not allowed.',
    ]);
    expect(
      lines({ id: 1, secret: 'x' }, { properties: { id: { type: 'string' }, secret: false } }),
    ).toEqual([
      '$.id type #/properties/id/type: Instance type "number" is invalid. Expected "string".',
      '$ properties #/properties/secret: Property "secret" is not allowed.',
    ]);
    expect(lines([1, 'a', 'b'], { prefixItems: [{ type: 'string' }], items: false })).toEqual([
      '$[0] type #/prefixItems/0/type: Instance type "number" is invalid. Expected "string".',
      '$ items #/items: Item 1 is not allowed.',
      '$ items #/items: Item 2 is not allowed.',
    ]);
  });

  it('names the refused property, item or name for other false schemas', () => {
    const lines = (value: unknown, schema: JsonSchema): string[] =>
      validateSchema(value, schema).errors.map((e) => `${e.path} ${e.keyword}: ${e.message}`);
    expect(
      lines({ a: { 'b/c': 1 } }, { properties: { a: { properties: { 'b/c': false } } } }),
    ).toEqual(['$.a properties: Property "b/c" is not allowed.']);
    expect(lines({ xa: 1 }, { patternProperties: { '^x': false } })).toEqual([
      '$ patternProperties: Property "xa" is not allowed.',
    ]);
    expect(lines({ a: 1 }, { propertyNames: false })).toEqual([
      '$ propertyNames: Property name "a" is not allowed.',
    ]);
    expect(
      lines([1, 'a'], {
        $schema: 'http://json-schema.org/draft-07/schema#',
        items: [{ type: 'string' }],
        additionalItems: false,
      }),
    ).toEqual([
      '$[0] type: Instance type "number" is invalid. Expected "string".',
      '$ additionalItems: Item 1 is not allowed.',
    ]);
    expect(lines(1, false)).toEqual(['$ false: No value is allowed here (the schema is false).']);
    expect(
      lines({ a: 1 }, { properties: { a: { $ref: '#/$defs/no' } }, $defs: { no: false } }),
    ).toEqual(['$.a false: No value is allowed here (the schema is false).']);
  });

  it('reports a typed additionalProperties failure once, at the property', () => {
    const result = validateSchema(
      { id: 1, extra: 2 },
      { properties: { id: { type: 'string' } }, additionalProperties: { type: 'string' } },
    );
    expect(result.errors.map((e) => `${e.path} ${e.schemaPath}`)).toEqual([
      '$.id #/properties/id/type',
      '$.extra #/additionalProperties/type',
    ]);
  });

  it('reports missing properties and wrong types', () => {
    const result = validateSchema({ qty: 'two' }, order);
    expect(result.errors.map((e) => `${e.path}: ${e.message}`)).toEqual([
      '$: Instance does not have required property "id".',
      '$.qty: Instance type "string" is invalid. Expected "integer".',
    ]);
  });

  it('resolves local $refs and $defs, and supports boolean schemas', () => {
    const schema: JsonSchema = {
      $defs: { money: { type: 'number', minimum: 0 } },
      type: 'object',
      properties: { total: { $ref: '#/$defs/money' } },
    };
    expect(validateSchema({ total: 3 }, schema).valid).toBe(true);
    expect(validateSchema({ total: -1 }, schema).errors.map((e) => e.path)).toEqual(['$.total']);
    expect(validateSchema('anything', true).valid).toBe(true);
    expect(validateSchema('anything', false).valid).toBe(false);
  });

  it('picks the draft from $schema, or the option', () => {
    // Draft 4: exclusiveMaximum is a boolean modifier of maximum.
    const draft4: JsonSchema = {
      $schema: 'http://json-schema.org/draft-04/schema#',
      maximum: 5,
      exclusiveMaximum: true,
    };
    expect(validateSchema(5, draft4).valid).toBe(false);
    expect(validateSchema(4, draft4).valid).toBe(true);
    const { $schema: _, ...noDraft } = draft4 as Record<string, unknown>;
    expect(validateSchema(5, noDraft, { draft: '4' }).valid).toBe(false);
    // 2020-12 (the default): exclusiveMaximum is a number.
    expect(validateSchema(5, { exclusiveMaximum: 5 }).valid).toBe(false);
    expect(validateSchema(4.5, { exclusiveMaximum: 5 }).valid).toBe(true);
    expect(() => validateSchema(1, {}, { draft: '3' as never })).toThrow(
      "option draft must be '4', '6', '7', '2019-09' or '2020-12'",
    );
  });

  it('checks common formats', () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: { at: { format: 'date-time' }, email: { format: 'email' } },
    };
    expect(
      validateSchema({ at: '2026-12-08T10:00:00Z', email: 'ada@example.com' }, schema).valid,
    ).toBe(true);
    expect(validateSchema({ at: 'yesterday' }, schema).errors[0]?.message).toBe(
      'String does not match format "date-time".',
    );
  });

  it('never changes the schema and reuses its compiled form', () => {
    const schema = {
      type: 'object',
      properties: { a: { $ref: '#/$defs/a' } },
      $defs: { a: { type: 'string' } },
    };
    const before = JSON.stringify(schema);
    expect(validateSchema({ a: 1 }, schema).valid).toBe(false);
    expect(validateSchema({ a: 'x' }, schema).valid).toBe(true);
    expect(JSON.stringify(schema)).toBe(before);
  });

  it('explains schemas it cannot use', () => {
    expect(() => validateSchema(1, null as never)).toThrow(
      'A JSON Schema must be an object or a boolean, but got null.',
    );
    expect(() => validateSchema(1, [] as never)).toThrow('but got an array');
    expect(() => validateSchema(1, { type: 'number', check: () => true })).toThrow(
      'The schema is not plain JSON data',
    );
    expect(() =>
      validateSchema({ a: 1 }, { properties: { a: { $ref: 'other.json#/x' } } }),
    ).toThrow(
      /^The schema could not be used: Unresolved \$ref "other\.json#\/x"\..* Only references inside the schema/,
    );
  });

  it('decodes property names the validator percent-encodes (spaces, braces, %)', () => {
    const schema = {
      properties: {
        'gift wrap': { type: 'boolean' },
        '{x}': { type: 'string' },
        '50%': { type: 'number' },
      },
      additionalProperties: false,
    };
    expect(
      validateSchema({ 'gift wrap': 'yes', '{x}': 1, '50%': 'half' }, schema).errors.map(
        (e) => `${e.path} ${e.keyword}`,
      ),
    ).toEqual(["$['gift wrap'] type", "$['{x}'] type", "$['50%'] type"]);
  });
});
